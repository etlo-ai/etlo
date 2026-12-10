import {
  redact,
  request,
  requestBody,
  SignInNeeded,
  waitFor,
  type ConnectorContext,
  type PageVisit,
  type RequestOptions,
  type SelectorExtraction,
  type StreamedResponse,
} from '../connector.ts'
import type { PageRequest } from './page-sequence.ts'
import { pageItems } from './page-records.ts'
import { followedLinkQuery, type RequestWithHeaders } from './request-auth.ts'
import type { BuiltRequest, ScriptedFileRequest, SpecRequests } from './request-builder.ts'
import { openStartPage, REFUSED_STATUSES, sameAddress, signedInFetch } from './signed-in.ts'
import type { BrowserConnectorSpec, ConnectorSpec, PageExtractionSpec, StreamSpec } from './spec.ts'
import { TokenExchange } from './token-exchange.ts'

type Exchange<T> = (ctx: ConnectorContext, url: string, init: RequestInit) => Promise<T>

const PAGE_WAIT_MS = 15_000

function selectorExtraction(page: PageExtractionSpec): SelectorExtraction {
  const extraction: SelectorExtraction = { waitMs: PAGE_WAIT_MS }
  if (page.waitFor !== undefined) extraction.waitFor = page.waitFor
  if (page.next !== undefined) extraction.next = page.next
  if (page.jsonScript !== undefined) {
    extraction.jsonScript = page.jsonScript
    return extraction
  }
  if (page.items !== undefined) extraction.items = page.items
  if (page.fields !== undefined) {
    extraction.fields = Object.fromEntries(
      Object.entries(page.fields).map(([name, field]) => [
        name,
        typeof field === 'string' ? { selector: field } : field,
      ]),
    )
  }
  if (page.loadMore !== undefined) extraction.loadMore = page.loadMore
  if (page.scroll !== undefined) extraction.scroll = page.scroll
  return extraction
}

function requestInit(
  method: 'GET' | 'POST',
  req: PageRequest,
  headers: Record<string, string>,
): RequestWithHeaders {
  if (method === 'GET') return { headers }
  return { method: 'POST', headers, body: req.body && JSON.stringify(req.body) }
}

function responseErrors(json: unknown) {
  const errors = (json as { errors?: unknown } | null)?.errors
  if (!Array.isArray(errors) || errors.length === 0) return null
  const messages = errors.map((error) => {
    const message = (error as { message?: unknown } | null)?.message
    return typeof message === 'string' ? message : JSON.stringify(error)
  })
  const text = messages.join('; ')
  return `the API returned ${errors.length === 1 ? 'an error' : `${errors.length} errors`}: ${text.length > 500 ? `${text.slice(0, 500)}…` : text}`
}

export class ReadTransport {
  private lastRequestAt = 0
  private readonly tokens: TokenExchange | null
  private startPage: Promise<void> | null = null
  private loadedStartPage: { requestedUrl: string; visit: PageVisit } | null = null
  private readonly sendCtx: ConnectorContext

  constructor(
    private readonly spec: ConnectorSpec,
    private readonly requests: SpecRequests,
    private readonly ctx: ConnectorContext,
  ) {
    const auth = spec.auth
    const held = auth.type === 'token_exchange' || auth.type === 'jwt'
    this.tokens = held ? new TokenExchange(auth, requests.authTemplates, ctx) : null
    const browser = spec.transport === 'browser'
    this.sendCtx = browser ? { ...ctx, fetch: signedInFetch(spec.name, ctx.fetch) } : ctx
  }

  async throttle(stream: StreamSpec) {
    await this.startPageOpened()
    const limit = stream.rateLimit ?? this.spec.rateLimit
    const limited = limit ? 1000 / limit.requestsPerSecond : 0
    const paced = this.spec.transport === 'browser' ? this.spec.browser.delayMs : 0
    const gap = Math.max(limited, paced)
    if (gap === 0) return
    const wait = this.lastRequestAt + gap - Date.now()
    if (wait > 0) await waitFor(this.ctx, wait, paced > limited ? 'pace' : 'rate limit')
    this.lastRequestAt = Date.now()
  }

  async preparePage(stream: StreamSpec, request: PageRequest) {
    await this.startPageOpened()
    if (stream.page && this.isStartPage(request.url.toString())) return
    await this.throttle(stream)
  }

  startPageOpened() {
    if (this.spec.transport !== 'browser') return Promise.resolve()
    this.startPage ??= this.openStartPage(this.spec)
    return this.startPage
  }

  async extractedPage(stream: StreamSpec, label: string, request: PageRequest, page: PageExtractionSpec) {
    const browser = this.browserPage()
    const target = request.url.toString()
    const visit = this.takeStartPage(target) ?? (await browser.navigate(target))
    if (REFUSED_STATUSES.has(visit.status)) {
      throw new SignInNeeded(this.spec.name, `${label}: ${visit.url} answered ${visit.status}`)
    }
    if (visit.status >= 400) {
      const message =
        `${label}: ${visit.url} answered ${visit.status}; check the stream's path, or whether the site moved ` +
        'the page or ended the session'
      throw new Error(redact(message, this.ctx.secrets))
    }
    const extracted = await browser.extract(selectorExtraction(page))
    if (page.jsonScript !== undefined) {
      if (extracted.json === undefined || extracted.json === null) {
        throw new Error(
          `${label}: ${visit.url} had no readable JSON at ${page.jsonScript.selector}; check page.jsonScript.selector`,
        )
      }
      const raw = pageItems(label, stream, extracted.json)
      const body = page.next !== undefined ? { next: extracted.next } : extracted.json
      return { response: { json: body, headers: new Headers() }, raw }
    }
    return { response: { json: extracted, headers: new Headers() }, raw: extracted.items }
  }

  async fetchPage(
    stream: StreamSpec,
    label: string,
    { request: req, headers }: BuiltRequest,
    { method = stream.method, retries }: { method?: 'GET' | 'POST'; retries?: number } = {},
  ) {
    const init = requestInit(method, req, headers)
    const rules = this.rulesOf(stream)
    const options: RequestOptions = retries === undefined ? { rules } : { rules, retries }
    const response = await this.sendVia(req.url, init, (ctx, url, sent) => request(ctx, url, sent, options))
    if (method === 'POST') {
      const errors = responseErrors(response.json)
      if (errors) throw new Error(`${label}: ${redact(errors, this.ctx.secrets)}`)
    }
    return response
  }

  async fetchBatch(stream: StreamSpec, label: string, built: BuiltRequest, method: 'GET' | 'POST') {
    await this.throttle(stream)
    return this.fetchPage(stream, label, built, { method })
  }

  requestedFile(
    stream: StreamSpec,
    { request: req, headers }: BuiltRequest,
    { retries }: { retries?: number } = {},
  ) {
    const init = requestInit(stream.method, req, headers)
    const rules = this.rulesOf(stream)
    const options: RequestOptions = retries === undefined ? { rules } : { rules, retries }
    return this.sendVia(req.url, init, (ctx, url, sent) => requestBody(ctx, url, sent, options))
  }

  async fetchFile(
    stream: StreamSpec,
    url: URL,
    firstHeaders: Record<string, string>,
  ): Promise<StreamedResponse> {
    await this.throttle(stream)
    const options = { rules: this.rulesOf(stream) }
    const exchange: Exchange<StreamedResponse> = (ctx, target, sent) =>
      requestBody(ctx, target, sent, options)
    if (!(await this.requests.onBaseOrigin(this.ctx, url))) {
      return exchange(this.sendCtx, url.href, { headers: {} })
    }
    const headers = { ...firstHeaders }
    await this.requests.authenticate(this.ctx, followedLinkQuery(url), headers)
    return this.sendVia(url, { headers }, exchange)
  }

  async fetchScriptFile(
    stream: StreamSpec,
    { url, headers, host }: ScriptedFileRequest,
    signal: AbortSignal,
  ): Promise<StreamedResponse> {
    await this.throttle(stream)
    const options = { rules: this.rulesOf(stream) }
    const callCtx = { ...this.sendCtx, signal }
    const exchange: Exchange<StreamedResponse> = (_ctx, target, sent) =>
      requestBody(callCtx, target, sent, options)
    if (host === 'other') return exchange(callCtx, url.href, { headers })
    return this.sendVia(url, { headers }, exchange)
  }

  private async sendVia<T>(url: URL, init: RequestWithHeaders, exchange: Exchange<T>) {
    await this.startPageOpened()
    const sendAs = (target: string, sent: RequestInit) => exchange(this.sendCtx, target, sent)
    const onBase = await this.requests.onBaseOrigin(this.ctx, url)
    if (!this.tokens || !onBase) return sendAs(url.toString(), init)
    return this.tokens.send({ url, init }, sendAs)
  }

  private rulesOf(stream: StreamSpec) {
    return [...stream.responseRules, ...this.spec.responseRules]
  }

  private isStartPage(url: string) {
    const loaded = this.loadedStartPage
    return loaded !== null && (sameAddress(loaded.requestedUrl, url) || sameAddress(loaded.visit.url, url))
  }

  private takeStartPage(url: string): PageVisit | null {
    const loaded = this.loadedStartPage
    this.loadedStartPage = null
    if (!loaded) return null
    if (sameAddress(loaded.requestedUrl, url) || sameAddress(loaded.visit.url, url)) return loaded.visit
    return null
  }

  private async openStartPage(spec: BrowserConnectorSpec) {
    const requestedUrl = await this.requests.templates.text(
      spec.browser.startPage,
      'browser.startPage',
      this.ctx,
    )
    const visit = await openStartPage(spec, this.requests.templates, this.ctx)
    this.loadedStartPage = { requestedUrl, visit }
    this.lastRequestAt = Date.now()
  }

  private browserPage() {
    const page = this.ctx.page
    if (!page) {
      throw new Error(
        `${this.spec.name} reads a website, so it runs only where the engine has a browser: open the desktop app`,
      )
    }
    return page
  }
}
