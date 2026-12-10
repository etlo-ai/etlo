import type { BrowserPage, ExtractedPage, PageVisit, SelectorExtraction } from '@etlo/connector-sdk'

export interface InPageRequest {
  url: string
  method: string
  headers: Record<string, string>
  body?: string
}

export interface InPageResponse {
  url: string
  status: number
  headers: Record<string, string>
  body: string
}

export interface PageChannel {
  navigate(url: string): Promise<PageVisit>
  fetch(request: InPageRequest): Promise<InPageResponse>
  extract(extraction: SelectorExtraction): Promise<ExtractedPage>
}

export type PageOp =
  | { op: 'navigate'; url: string }
  | { op: 'fetch'; request: InPageRequest }
  | { op: 'extract'; extraction: SelectorExtraction }

export function runPageOp(channel: PageChannel, op: PageOp): Promise<unknown> {
  switch (op.op) {
    case 'navigate':
      return channel.navigate(op.url)
    case 'fetch':
      return channel.fetch(op.request)
    case 'extract':
      return channel.extract(op.extraction)
  }
}

function abortable<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

// https://fetch.spec.whatwg.org/#null-body-status
const NULL_BODY_STATUSES = new Set([101, 103, 204, 205, 304])

function bodyText(body: RequestInit['body']) {
  if (body === undefined || body === null) return undefined
  if (typeof body === 'string') return body
  if (body instanceof URLSearchParams) return body.toString()
  throw new Error('A request sent from inside the page carries its body as text')
}

export function pageTransport(
  channel: PageChannel,
  checkHost: (hostname: string) => void,
  signal: AbortSignal,
) {
  const fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    checkHost(url.hostname)
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = bodyText(init?.body)
    const request: InPageRequest = {
      url: url.toString(),
      method,
      headers,
      ...(body === undefined ? {} : { body }),
    }
    const answer = await abortable(channel.fetch(request), signal)
    const empty = NULL_BODY_STATUSES.has(answer.status)
    return new Response(empty ? null : answer.body, { status: answer.status, headers: answer.headers })
  }) as typeof globalThis.fetch
  const page: BrowserPage = {
    navigate: (url) => {
      checkHost(new URL(url).hostname)
      return abortable(channel.navigate(url), signal)
    },
    extract: (extraction) => abortable(channel.extract(extraction), signal),
  }
  return { fetch, page }
}
