import { normalizeHost } from '@etlo/connector-sdk'
import { publicAddresses } from '@etlo/connector-sdk/network'

const MAX_REDIRECTS = 5

export async function assertPublicHost(hostname: string) {
  await publicAddresses(hostname)
}

export interface PublicFetchOptions {
  checkHost?: (hostname: string) => void
  allowPrivateNetwork?: boolean
  privateHost?: (hostname: string) => boolean
}

const REQUEST_OPTIONS = ['method', 'headers', 'body', 'signal'] as const

function requestOptions(init: RequestInit): RequestInit {
  const allowed: readonly string[] = REQUEST_OPTIONS
  const refused = Object.keys(init).filter((key) => !allowed.includes(key))
  if (refused.length > 0) {
    throw new Error(
      `A request here takes only ${REQUEST_OPTIONS.join(', ')}; remove ${refused.join(', ')}, which would ` +
        'send it past the check on the address it connects to',
    )
  }
  return Object.fromEntries(REQUEST_OPTIONS.map((key) => [key, init[key]])) as RequestInit
}

export async function publicFetch(
  input: string | URL,
  givenInit: RequestInit = {},
  options: PublicFetchOptions = {},
) {
  let init = requestOptions(givenInit)
  let url = new URL(input)
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error('Only http(s) URLs can be fetched')
    }
    const hostname = normalizeHost(url.hostname)
    options.checkHost?.(hostname)
    const reachable = options.allowPrivateNetwork || options.privateHost?.(hostname)
    const response = reachable
      ? await fetch(url, { ...init, redirect: 'manual' })
      : await fetchAtPublicAddress(url, { ...init, redirect: 'manual' })
    const location = response.headers.get('location')
    if (!REDIRECT_STATUSES.has(response.status) || !location) return { response, url }
    await response.body?.cancel()
    const next = new URL(location, url)
    init = redirectedInit(init, { status: response.status, from: url, to: next })
    url = next
  }
  throw new Error(`Too many redirects from ${new URL(input).hostname}`)
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308])

const BODY_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
]

interface Redirect {
  status: number
  from: URL
  to: URL
}

function redirectedInit(init: RequestInit, redirect: Redirect): RequestInit {
  const kept = becomesGet(init, redirect.status) ? withoutBody(init) : keptBody(init, redirect)
  if (redirect.to.origin === redirect.from.origin) return kept
  return { ...kept, headers: crossOriginHeaders(kept.headers) }
}

function becomesGet(init: RequestInit, status: number) {
  const method = (init.method ?? 'GET').toUpperCase()
  if (status === 303) return method !== 'GET' && method !== 'HEAD'
  return (status === 301 || status === 302) && method === 'POST'
}

function withoutBody(init: RequestInit): RequestInit {
  const headers = new Headers(init.headers)
  for (const name of BODY_HEADERS) headers.delete(name)
  return { ...init, method: 'GET', headers, body: undefined }
}

function keptBody(init: RequestInit, { status, from, to }: Redirect): RequestInit {
  if (init.body === null || init.body === undefined) return init
  const refused = `A ${status} redirect from ${from.origin} to ${to.origin} was refused`
  if (to.origin !== from.origin) {
    throw new Error(
      `${refused}: the request has a body, and a body is not sent on to another origin, as the auth headers ` +
        `are not; if the API has moved there, send the request to ${to.origin} itself`,
    )
  }
  if (!resendable(init.body)) {
    throw new Error(
      `${refused}: the request's body is a stream, which can be sent only once; give the body as a string or ` +
        'bytes so it can follow the redirect',
    )
  }
  return init
}

const CROSS_ORIGIN_HEADERS = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'content-type',
  'user-agent',
])

function crossOriginHeaders(headers: RequestInit['headers']) {
  const kept = new Headers()
  for (const [name, value] of new Headers(headers)) if (CROSS_ORIGIN_HEADERS.has(name)) kept.set(name, value)
  return kept
}

const NOT_CONNECTED = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH'])

const notConnected = (error: unknown) =>
  error instanceof Error && NOT_CONNECTED.has(String((error as { code?: unknown }).code))

const resendable = (body: BunFetchRequestInit['body']) =>
  body === null ||
  body === undefined ||
  typeof body === 'string' ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body) ||
  body instanceof Blob ||
  body instanceof FormData ||
  body instanceof URLSearchParams

async function fetchAtPublicAddress(url: URL, init: BunFetchRequestInit) {
  const hostname = normalizeHost(url.hostname)
  const resolved = await publicAddresses(hostname)
  const ipLiteral = resolved[0] === hostname
  if (ipLiteral) return fetch(url, init)
  const addresses = resendable(init.body) ? resolved : resolved.slice(0, 1)
  const headers = new Headers(init.headers)
  headers.set('host', url.port ? `${hostname}:${url.port}` : hostname)
  const pinned = { ...init, headers, tls: { serverName: hostname } }
  for (const [i, address] of addresses.entries()) {
    const target = new URL(url)
    target.hostname = address.includes(':') ? `[${address}]` : address
    try {
      const response = await fetch(target, pinned)
      Object.defineProperty(response, 'url', { value: url.href })
      return response
    } catch (error) {
      if (i === addresses.length - 1 || !notConnected(error)) throw error
    }
  }
  throw new Error(`Couldn't resolve ${hostname}`)
}
