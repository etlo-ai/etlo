import {
  errorMessage,
  type ExtractedPage,
  type PageVisit,
  type SelectorExtraction,
} from '@etlo/connector-sdk'
import {
  browserRefusal,
  errorMaskedBySession,
  maskedBySession,
  reachableBrowserAddress,
  rulesWhileReading,
} from '@etlo/connector-sdk/network'
import { extractFrom } from '@etlo/connector-sdk/page-extraction'
import { clickTargetIn, pageTextOf } from '@etlo/connector-sdk/page-inspection'
import { parseHTML } from 'linkedom'
import type {
  BrowserHost,
  CapturedRequest,
  HostCall,
  HostReply,
  HostSessionOptions,
  RequestKind,
} from '../browser/protocol.ts'
import { HOST_CONNECTED, HOST_PATH, HOST_PROTOCOL, TOKEN_PROTOCOL_PREFIX } from '../browser/protocol.ts'
import type { PartitionLedger } from '../browser/browser-hosts.ts'
import type { InPageRequest, InPageResponse } from '../connector-side/page-channel.ts'
import type { SignInPage } from './fixture-site.ts'
import { onCleanup } from './harness.ts'

export { fixtureSite, fixtureUser, PROFILE } from './fixture-site.ts'

interface TestSession {
  partition: string
  options: HostSessionOptions
  url: URL | null
  status: number
  html: string
  requests: CapturedRequest[]
  bodies: Map<string, string>
  signingIn: boolean
  stream: string | null
}

type SimulatedUser = (page: SignInPage) => Promise<void>

export interface TestHostOptions {
  user?: SimulatedUser
}

const MAX_REDIRECTS = 5

const SUBRESOURCE = /<(img|script|video|audio|source|link)\b[^>]*?\b(?:src|href)="([^"]+)"/gi

const INLINE_SCRIPT = /<script>([\s\S]*?)<\/script>/gi

const SCRIPT_FETCH = /\bfetch\(\s*'([^']+)'\s*(?:,\s*\{\s*method:\s*'([A-Z]+)'\s*\}\s*)?\)/g

interface SentRequest {
  method: string
  body?: string | undefined
  kind: RequestKind
}

const PAGE_LOAD: SentRequest = { method: 'GET', kind: 'document' }

function kindOfTag(tag: string): RequestKind {
  switch (tag.toLowerCase()) {
    case 'img':
      return 'image'
    case 'script':
      return 'script'
    case 'link':
      return 'stylesheet'
    default:
      return 'media'
  }
}

function isRedirectLocation(status: number, location: string | null): location is string {
  return status >= 300 && status < 400 && location !== null
}

function switchesRedirectToGet(status: number, method: string): boolean {
  return status === 303 || (method === 'POST' && status < 303)
}

export class TestBrowserHost implements BrowserHost {
  private readonly sessions = new Map<string, TestSession>()
  private readonly jars = new Map<string, Map<string, string>>()
  readonly signInsShown: string[] = []
  readonly inspectionsShown: string[] = []
  readonly forgotten: string[] = []
  private requestCount = 0

  constructor(private readonly options: TestHostOptions = {}) {}

  async open(session: string, options: HostSessionOptions) {
    const opened: TestSession = {
      partition: options.partition,
      options,
      url: null,
      status: 0,
      html: '',
      requests: [],
      bodies: new Map(),
      signingIn: false,
      stream: null,
    }
    this.sessions.set(session, opened)
  }

  async readStream(session: string, stream: string | null) {
    this.session(session).stream = stream
  }

  async navigate(session: string, url: string) {
    const open = this.session(session)
    return this.masked(open, () => this.load(open, new URL(url), PAGE_LOAD))
  }

  async extract(session: string, extraction: SelectorExtraction): Promise<ExtractedPage> {
    const open = this.session(session)
    return this.masked(open, async () => this.extractFromPage(open, extraction))
  }

  private extractFromPage(open: TestSession, extraction: SelectorExtraction) {
    if (!open.url) throw new Error('No page has loaded in this session: navigate before reading it')
    const { document } = parseHTML(open.html)
    if (extraction.waitFor !== undefined && !document.querySelector(extraction.waitFor)) {
      throw new Error(
        `${open.url} never showed ${extraction.waitFor}: the site may have changed its layout; check the ` +
          "stream's page.waitFor against the page",
      )
    }
    return extractFrom(document, extraction, open.url.toString())
  }

  async fetch(session: string, request: InPageRequest) {
    const open = this.session(session)
    const page = open.url
    if (!page) {
      throw new Error('No page has loaded in this session: navigate before sending from inside it')
    }
    return this.masked(open, async () => {
      const sent: SentRequest = { method: request.method, body: request.body, kind: 'fetch' }
      const headersFor = (target: URL) => ({
        ...request.headers,
        ...(target.origin === page.origin ? this.cookieHeader(open) : {}),
      })
      const { response, url } = await this.follow(open, new URL(request.url, page), sent, headersFor)
      const headers = Object.fromEntries([...response.headers].filter(([name]) => name !== 'set-cookie'))
      const answer: InPageResponse = {
        url: url.toString(),
        status: response.status,
        headers,
        body: await response.text(),
      }
      return answer
    })
  }

  async signIn(session: string, url: string) {
    const open = this.session(session)
    this.signInsShown.push(open.partition)
    return this.masked(open, async () => {
      open.signingIn = true
      try {
        let visit = await this.load(open, new URL(url), PAGE_LOAD)
        const page: SignInPage = {
          submit: async (path, fields) => {
            const form: SentRequest = {
              method: 'POST',
              body: new URLSearchParams(fields).toString(),
              kind: 'document',
            }
            const headers = { 'content-type': 'application/x-www-form-urlencoded' }
            visit = await this.load(open, new URL(path, open.url ?? url), form, headers)
            return visit
          },
        }
        await this.options.user?.(page)
        return visit
      } finally {
        open.signingIn = false
      }
    })
  }

  private async load(open: TestSession, url: URL, sent: SentRequest, headers: Record<string, string> = {}) {
    open.requests = []
    open.bodies = new Map()
    const headersFor = () => ({ ...headers, ...this.cookieHeader(open) })
    const { response, url: ended } = await this.follow(open, url, sent, headersFor)
    const html = (response.headers.get('content-type') ?? '').includes('text/html')
    const text = await response.text()
    open.html = text
    open.url = ended
    open.status = response.status
    if (html) {
      await this.loadSubresources(open, ended, text)
      await this.runScriptFetches(open, ended, text)
    }
    const visit: PageVisit = { url: ended.toString(), status: response.status }
    return visit
  }

  private async runScriptFetches(open: TestSession, page: URL, html: string) {
    for (const [, script = ''] of html.matchAll(INLINE_SCRIPT)) {
      for (const [, address = '', method = 'GET'] of script.matchAll(SCRIPT_FETCH)) {
        const cookies = (target: URL) => (target.origin === page.origin ? this.cookieHeader(open) : {})
        const sent: SentRequest = { method, kind: 'fetch' }
        const fetched = await this.follow(open, new URL(address, page), sent, cookies).catch(() => null)
        await fetched?.response.body?.cancel()
      }
    }
  }

  private async loadSubresources(open: TestSession, page: URL, html: string) {
    for (const [, tag = '', address = ''] of html.matchAll(SUBRESOURCE)) {
      const url = new URL(address, page)
      const sent: SentRequest = { method: 'GET', kind: kindOfTag(tag) }
      const cookies = (target: URL) => (target.origin === page.origin ? this.cookieHeader(open) : {})
      const loaded = await this.follow(open, url, sent, cookies).catch(() => null)
      await loaded?.response.body?.cancel()
    }
  }

  private async follow(
    open: TestSession,
    start: URL,
    sent: SentRequest,
    headersFor: (target: URL) => Record<string, string>,
  ) {
    const rules = rulesWhileReading(open.options.rules, open.stream)
    let target = start
    let { method, body } = sent
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const headers = headersFor(target)
      const captured = this.capture(open, { url: target.href, method, kind: sent.kind, headers })
      const refusal = browserRefusal(rules, {
        url: target,
        method,
        script: sent.kind === 'script',
        signingIn: open.signingIn,
      })
      if (refusal) {
        captured.refused = refusal
        throw new Error(refusal)
      }
      await reachableBrowserAddress(rules, target.hostname)
      const init: RequestInit = { method, headers, redirect: 'manual' }
      if (body !== undefined) init.body = body
      const response = await fetch(target, init)
      this.keepCookies(open, response)
      captured.status = response.status
      captured.contentType = response.headers.get('content-type')
      const location = response.headers.get('location')
      if (!isRedirectLocation(response.status, location)) {
        const body = await response.clone().text()
        open.bodies.set(captured.id, body)
        captured.size = body.length
        return { response, url: target }
      }
      await response.body?.cancel()
      // HTTP: a 303, or a 301 or 302 answering a POST, is followed as a GET.
      if (switchesRedirectToGet(response.status, method)) {
        method = 'GET'
        body = undefined
      }
      target = new URL(location, target)
    }
    throw new Error(`${start} redirected more than ${MAX_REDIRECTS} times`)
  }

  private capture(
    open: TestSession,
    request: Pick<CapturedRequest, 'url' | 'method' | 'kind' | 'headers'>,
  ): CapturedRequest {
    const captured: CapturedRequest = {
      id: `r${++this.requestCount}`,
      ...request,
      status: null,
      contentType: null,
      size: null,
    }
    open.requests.push(captured)
    return captured
  }

  async close(session: string) {
    this.sessions.delete(session)
  }

  async forget(partition: string) {
    this.forgotten.push(partition)
    this.jars.delete(partition)
  }

  async show(session: string) {
    this.inspectionsShown.push(this.session(session).partition)
  }

  async requests(session: string) {
    const open = this.session(session)
    return this.masked(open, async () => open.requests)
  }

  async responseBody(session: string, request: string) {
    const open = this.session(session)
    return this.masked(open, async () => {
      const body = open.bodies.get(request)
      if (body === undefined) {
        throw new Error(
          `Request ${request} has no response to read: it was refused, never answered, or made by an earlier ` +
            'page. List the requests of the page loaded now.',
        )
      }
      return body
    })
  }

  async click(session: string, selector: string) {
    const open = this.session(session)
    return this.masked(open, async () => {
      const page = this.loaded(open)
      const target = clickTargetIn(parseHTML(open.html).document, selector, page.href)
      if ('refused' in target) throw new Error(target.refused)
      if ('link' in target) return this.load(open, new URL(target.link), PAGE_LOAD)
      const visit: PageVisit = { url: page.href, status: open.status }
      return visit
    })
  }

  async scroll(session: string) {
    this.loaded(this.session(session))
    return { top: 0, height: 0, atEnd: true }
  }

  async read(session: string, selector: string | undefined, limit: number) {
    const open = this.session(session)
    return this.masked(open, async () => {
      this.loaded(open)
      const page = /<body\b/i.test(open.html)
        ? open.html
        : `<html><body>${open.html.replace(/<!doctype[^>]*>/i, '')}</body></html>`
      return pageTextOf(parseHTML(page).document, selector, limit)
    })
  }

  async handOver(from: string, to: string) {
    this.jars.set(to, this.jars.get(from) ?? new Map())
    this.jars.delete(from)
  }

  private loaded(open: TestSession) {
    if (!open.url) throw new Error('No page has loaded in this session: open one first')
    return open.url
  }

  private async masked<T>(open: TestSession, work: () => Promise<T>): Promise<T> {
    const before = [...this.jar(open).values()]
    const kept = () => [...before, ...this.jar(open).values()]
    let result: T
    try {
      result = await work()
    } catch (error) {
      throw errorMaskedBySession(error, kept())
    }
    return maskedBySession(result, kept())
  }

  private session(id: string) {
    const open = this.sessions.get(id)
    if (!open) throw new Error(`No session ${id} is open in the browser host`)
    return open
  }

  private jar(open: TestSession) {
    let jar = this.jars.get(open.partition)
    if (!jar) this.jars.set(open.partition, (jar = new Map()))
    return jar
  }

  private cookieHeader(open: TestSession): Record<string, string> {
    const cookies = [...this.jar(open)].map(([name, value]) => `${name}=${value}`)
    return cookies.length > 0 ? { cookie: cookies.join('; ') } : {}
  }

  private keepCookies(open: TestSession, response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const [pair = ''] = line.split(';')
      const at = pair.indexOf('=')
      if (at > 0) this.jar(open).set(pair.slice(0, at).trim(), pair.slice(at + 1).trim())
    }
  }
}

export function memoryPartitionLedger(): PartitionLedger {
  const kept = new Map<string, boolean>()
  return {
    notePartition: (partition) => void kept.set(partition, kept.get(partition) ?? false),
    markForForgetting: (partition) => void kept.set(partition, true),
    partitionForgotten: (partition) => void kept.delete(partition),
    partitions: () => [...kept].map(([partition, forget]) => ({ partition, forget })),
  }
}

// Bun: a host call answered across a WebSocket, awaited with `expect(...).rejects`, loses its socket before the reply.
export async function failureOf(operation: Promise<unknown>) {
  try {
    await operation
  } catch (error) {
    return errorMessage(error)
  }
  return 'it succeeded'
}

async function answerHostCall(host: BrowserHost, text: string): Promise<HostReply> {
  const call = JSON.parse(text) as HostCall
  try {
    // TypeScript: the union of calls doesn't tie `call.args` to the operation `call.op` names, so it is cast.
    const operation = host[call.op] as (...args: unknown[]) => Promise<unknown>
    const result = await operation.apply(host, call.args)
    return { id: call.id, result: result ?? null }
  } catch (error) {
    return { id: call.id, error: errorMessage(error) }
  }
}

export async function connectBrowserHost(origin: string, token: string, host: BrowserHost) {
  const url = `${origin.replace(/^http/, 'ws')}${HOST_PATH}`
  const socket = new WebSocket(url, [HOST_PROTOCOL, `${TOKEN_PROTOCOL_PREFIX}${token}`])
  const taken = Promise.withResolvers<void>()
  socket.addEventListener('message', (event) => {
    const text = String(event.data)
    if (text === HOST_CONNECTED) return taken.resolve()
    void answerHostCall(host, text).then((reply) => socket.send(JSON.stringify(reply)))
  })
  socket.addEventListener('error', () => taken.reject(new Error('The engine refused the browser host')))
  onCleanup(() => socket.close())
  await taken.promise
  return socket
}
