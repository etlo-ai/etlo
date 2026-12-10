import {
  errorMessage,
  HttpError,
  redact,
  request,
  ResponseSkipped,
  type ConnectorContext,
  type Partition,
} from '../connector.ts'
import { signJwt } from './jwt.ts'
import { readPath } from './paths.ts'
import {
  attachToken,
  basicAuthorization,
  heldTokenQuery,
  setHeader,
  type RequestWithHeaders,
} from './request-auth.ts'
import { durationMs } from '../duration.ts'
import type { SignedJwtAuth, TokenExchangeAuth } from './spec.ts'

type TemplateValues = Pick<ConnectorContext, 'config' | 'secrets'>

interface TokenTemplates {
  text(text: string, where: string, values: TemplateValues): Promise<string>
  json(value: unknown, where: string, values: TemplateValues, partition: Partition): Promise<unknown>
}

interface UnauthorizedRequest {
  url: URL
  init: RequestWithHeaders
}

interface HeldToken {
  value: string
  refreshAtMs: number | null
}

type HeldTokenAuth = TokenExchangeAuth | SignedJwtAuth

interface TokenSource {
  next(): Promise<HeldToken>
}

type RefreshTokenCredentials = Extract<TokenExchangeAuth['credentials'], { type: 'refresh_token' }>

type JwtFields = Pick<SignedJwtAuth, 'algorithm' | 'key' | 'header' | 'claims' | 'lifetime'>

export class TokenExchange {
  private readonly run: TokenRun

  constructor(
    private readonly auth: HeldTokenAuth,
    templates: TokenTemplates,
    private readonly ctx: ConnectorContext,
  ) {
    const source =
      auth.type === 'jwt'
        ? new SignedJwtSource(auth, templates, ctx)
        : new TokenEndpoint(auth, templates, ctx)
    this.run = new TokenRun(source)
  }

  async send<T>(unauthorized: UnauthorizedRequest, send: (url: string, init: RequestInit) => Promise<T>) {
    const run = this.run
    const token = await run.token()
    const first = this.withToken(unauthorized, token)
    try {
      return await send(first.url, first.init)
    } catch (error) {
      if (!refusedToken(error)) throw error
      run.refused(token)
      this.ctx.log(
        'auth: the API refused the token (HTTP 401); getting a new one and sending the request again',
      )
    }
    const fresh = await run.token()
    const second = this.withToken(unauthorized, fresh)
    return send(second.url, second.init)
  }

  private withToken({ url, init }: UnauthorizedRequest, token: string) {
    const target = new URL(url)
    const headers = { ...init.headers }
    attachToken(this.auth.attach, token, { headers, query: heldTokenQuery(target) })
    return { url: target.toString(), init: { ...init, headers } }
  }
}

class TokenRun {
  private held: HeldToken | null = null
  private pending: Promise<HeldToken> | null = null

  constructor(private readonly source: TokenSource) {}

  async token() {
    const held = this.held
    if (held && (held.refreshAtMs === null || Date.now() < held.refreshAtMs)) return held.value
    this.pending ??= this.source.next().finally(() => (this.pending = null))
    this.held = await this.pending
    return this.held.value
  }

  refused(token: string) {
    if (this.held?.value === token) this.held = null
  }
}

class SignedJwtSource implements TokenSource {
  constructor(
    private readonly auth: SignedJwtAuth,
    private readonly templates: TokenTemplates,
    private readonly ctx: ConnectorContext,
  ) {}

  async next() {
    const values: TemplateValues = { config: this.ctx.config, secrets: this.ctx.secrets }
    const signed = await signedJwt(this.auth, 'auth', this.templates, values, this.ctx)
    return { value: signed.jwt, refreshAtMs: refreshTimeFor(signed.expiresAt - Date.now()) }
  }
}

class TokenEndpoint implements TokenSource {
  private readonly replaced: Record<string, string> = {}

  constructor(
    private readonly auth: TokenExchangeAuth,
    private readonly templates: TokenTemplates,
    private readonly ctx: ConnectorContext,
  ) {}

  async next() {
    const values: TemplateValues = {
      config: this.ctx.config,
      secrets: { ...this.ctx.secrets, ...this.replaced },
    }
    const { url, init } = await this.tokenRequest(values)
    let json: unknown
    try {
      const response = await request(this.ctx, url, init)
      json = response.json
    } catch (error) {
      if (this.ctx.signal.aborted) throw error
      // oxlint-disable-next-line eslint/preserve-caught-error -- no `cause`: it would carry the unmasked credentials
      throw new Error(redact(refusal(error), values.secrets))
    }
    const value = readPath(json, this.auth.token)
    if (typeof value !== 'string' || value === '') {
      throw new Error(
        `auth: the token endpoint's response has no token at "${this.auth.token}"; set auth.token to where it is`,
      )
    }
    this.ctx.credentialObtained?.(value)
    await this.keepRotated(json, values.secrets)
    return { value, refreshAtMs: this.refreshTime(json) }
  }

  private async keepRotated(json: unknown, secrets: Record<string, string>) {
    const credentials = this.auth.credentials
    if (credentials.type !== 'refresh_token') return
    const rotated = readPath(json, credentials.refreshTokenPath)
    const key = credentials.refreshToken
    if (typeof rotated !== 'string' || rotated === '' || rotated === secrets[key]) return
    this.replaced[key] = rotated
    try {
      await this.ctx.secretReplaced?.(key, rotated)
    } catch (error) {
      const message =
        `auth: the provider replaced the refresh token, but saving the new one failed: ${errorMessage(error)}. ` +
        'The old one may no longer work; if the next sync is refused, authorize the OAuth client again.'
      // oxlint-disable-next-line eslint/preserve-caught-error -- no `cause`: it would carry the unmasked token
      throw new Error(redact(message, { ...secrets, rotated }))
    }
  }

  private refreshTime(json: unknown) {
    const lifetimeMs = this.lifetimeMs(json, Date.now())
    return lifetimeMs === undefined ? null : refreshTimeFor(lifetimeMs)
  }

  private lifetimeMs(json: unknown, now: number) {
    const auth = this.auth
    if (auth.expiresAt !== undefined) {
      const expiresAt = instantMs(readPath(json, auth.expiresAt))
      if (expiresAt !== undefined) return Math.max(0, expiresAt - now)
    }
    const seconds = Number(readPath(json, auth.expiresIn))
    if (Number.isFinite(seconds) && seconds > 0) return seconds * 1000
    return durationMs(auth.lifetime)
  }

  private async tokenRequest(values: TemplateValues) {
    const auth = this.auth
    const templates = this.templates
    const base = await templates.text(auth.url, 'auth.url', values)
    const url = new URL(base)
    for (const [key, value] of Object.entries(auth.params)) {
      const rendered = await templates.text(value, `auth.params.${key}`, values)
      url.searchParams.set(key, rendered)
    }
    const headers: Record<string, string> = { accept: 'application/json' }
    for (const [key, value] of Object.entries(auth.headers)) {
      setHeader(headers, key, await templates.text(value, `auth.headers.${key}`, values))
    }
    const fields = await this.grantFields(values, headers)
    const body = await templates.json(auth.body, 'auth.body', values, {})
    Object.assign(fields, body)
    const init: RequestInit = { method: auth.method, headers }
    const into = auth.method === 'GET' ? 'query' : auth.in
    if (into === 'query') {
      for (const [key, value] of Object.entries(fields)) url.searchParams.set(key, fieldText(value))
    }
    if (into === 'json') {
      setHeader(headers, 'content-type', 'application/json')
      init.body = JSON.stringify(fields)
    }
    if (into === 'form') {
      const form = new URLSearchParams()
      for (const [key, value] of Object.entries(fields)) form.set(key, fieldText(value))
      setHeader(headers, 'content-type', 'application/x-www-form-urlencoded')
      init.body = form.toString()
    }
    return { url: url.toString(), init }
  }

  private async grantFields(values: TemplateValues, headers: Record<string, string>) {
    const credentials = this.auth.credentials
    const templates = this.templates
    const fields: Record<string, unknown> = {}
    if (credentials.type === 'login') return fields
    if (credentials.type === 'jwt_bearer') {
      const signed = await signedJwt(credentials, 'auth.credentials', templates, values, this.ctx)
      fields.grant_type = JWT_BEARER_GRANT
      fields.assertion = signed.jwt
      return fields
    }
    fields.grant_type = credentials.type
    if (credentials.type === 'refresh_token') fields.refresh_token = storedRefreshToken(credentials, values)
    if (credentials.type === 'password') {
      fields.username = await templates.text(credentials.username, 'auth.credentials.username', values)
      fields.password = await templates.text(credentials.password, 'auth.credentials.password', values)
    }
    if (credentials.clientId === undefined || credentials.clientSecret === undefined) return fields
    const where = 'auth.credentials'
    const clientId = await templates.text(credentials.clientId, `${where}.clientId`, values)
    const clientSecret = await templates.text(credentials.clientSecret, `${where}.clientSecret`, values)
    if (credentials.clientAuth === 'basic') {
      // RFC: RFC 6749 §2.3.1 form-encodes the client id and secret before they are joined for HTTP Basic.
      const basic = basicAuthorization(
        formEncoded(clientId),
        formEncoded(clientSecret),
        this.ctx.credentialObtained,
      )
      setHeader(headers, 'authorization', basic)
    } else {
      fields.client_id = clientId
      fields.client_secret = clientSecret
    }
    return fields
  }
}

function storedRefreshToken(credentials: RefreshTokenCredentials, values: TemplateValues) {
  const key = credentials.refreshToken
  const token = values.secrets[key]
  if (token) return token
  throw new Error(
    `auth: the refresh token setting "${key}" is empty; authorize the OAuth client and enter its refresh token in ` +
      "the source's settings",
  )
}

const formEncoded = (text: string) => new URLSearchParams({ value: text }).toString().slice('value='.length)

const JWT_BEARER_GRANT = 'urn:ietf:params:oauth:grant-type:jwt-bearer'

async function signedJwt(
  fields: JwtFields,
  where: string,
  templates: TokenTemplates,
  values: TemplateValues,
  ctx: ConnectorContext,
) {
  const key = await templates.text(fields.key, `${where}.key`, values)
  ctx.credentialObtained?.(key)
  const header: Record<string, string> = {}
  for (const [name, value] of Object.entries(fields.header)) {
    header[name] = await templates.text(value, `${where}.header.${name}`, values)
  }
  const rendered = await templates.json(fields.claims, `${where}.claims`, values, {})
  const claims = rendered as Record<string, unknown>
  const lifetimeMs = durationMs(fields.lifetime) ?? 0
  const signed = await signJwt({ algorithm: fields.algorithm, key, header, claims, lifetimeMs })
  ctx.credentialObtained?.(signed.jwt)
  return signed
}

function refreshTimeFor(lifetimeMs: number) {
  const marginMs = Math.min(REFRESH_MARGIN_MS, lifetimeMs / 2)
  return Date.now() + lifetimeMs - marginMs
}

const fieldText = (value: unknown) => (typeof value === 'string' ? value : JSON.stringify(value))

const REFRESH_MARGIN_MS = 60_000

function instantMs(value: unknown) {
  if (typeof value === 'number') return Number.isFinite(value) ? value * 1000 : undefined
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds)) return seconds * 1000
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : undefined
}

const refusedToken = (error: unknown) =>
  (error instanceof HttpError || error instanceof ResponseSkipped) && error.status === 401

function refusal(error: unknown) {
  const cause = errorMessage(error)
  if (!(error instanceof HttpError)) return `auth: couldn't get a token: ${cause}`
  return (
    `auth: the token endpoint refused the credentials (${cause}). Check them in the source's settings; a refresh ` +
    'token that was revoked or has expired has to be authorized again.'
  )
}
