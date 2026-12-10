import { createHash } from 'node:crypto'
import { Template, type ExpressionInput } from './expressions.ts'
import { readPath, setPath } from './paths.ts'
import type { StreamSpec } from './spec.ts'

type Pagination = StreamSpec['pagination']
type Keyset = NonNullable<StreamSpec['keyset']>

export interface PageRequest {
  url: URL
  body: Record<string, unknown> | undefined
}

export interface PageResponse {
  json: unknown
  headers: Headers
}

export interface PageStep {
  items: unknown[]
  next: () => Promise<PageRequest | null>
}

export interface PageExpressions {
  input: ExpressionInput
  at: string
}

export interface PageSequenceOptions {
  label: string
  pagination: Pagination
  keyset?: Keyset
  request: PageRequest
  laterParams?: Record<string, string | null>
  expressions?: PageExpressions
}

const copyRequest = (req: PageRequest, url = new URL(req.url)): PageRequest => ({
  url,
  body: req.body && structuredClone(req.body),
})

const sameKey = (a: unknown, b: unknown) => a !== undefined && b !== undefined && String(a) === String(b)

const MASK64 = 0xffff_ffff_ffff_ffffn

function hash64(text: string, seed: bigint): bigint {
  if (typeof Bun !== 'undefined' && typeof Bun.hash?.wyhash === 'function') {
    return Bun.hash.wyhash(text, seed)
  }
  let h = (0xcbf29ce484222325n ^ seed) & MASK64
  for (let i = 0; i < text.length; i++) {
    h ^= BigInt(text.charCodeAt(i))
    h = (h * 0x100000001b3n) & MASK64
  }
  return h
}

function pageRecordsFingerprint(raw: readonly unknown[]): string {
  let xor1 = 0n
  let sum1 = 0n
  let sum2 = 0n
  for (const record of raw) {
    const text = JSON.stringify(record)
    const h1 = hash64(text, 0n)
    const h2 = hash64(text, 0x9e37_79b9_7f4a_7c15n)
    xor1 ^= h1
    sum1 = (sum1 + h1) & MASK64
    sum2 = (sum2 + h2) & MASK64
  }
  return `${raw.length}:${xor1.toString(16)}:${sum1.toString(16)}:${sum2.toString(16)}`
}

const requestDigest = (req: PageRequest) =>
  createHash('sha256')
    .update(JSON.stringify([req.url.href, req.body ?? null]))
    .digest('hex')

export function inject(req: PageRequest, target: 'query' | 'body', name: string, value: unknown) {
  if (target === 'body') {
    req.body ??= {}
    setPath(req.body, name, value)
  } else {
    req.url.searchParams.set(name, String(value))
  }
}

interface Page {
  request: PageRequest
  response: PageResponse
  raw: unknown[]
}

interface Pager {
  start(req: PageRequest): void
  after(page: Page): PageRequest | null | Promise<PageRequest | null>
}

function pagerFor(pagination: Pagination, expressions: PageExpressions): Pager {
  switch (pagination.type) {
    case 'page':
      return pageNumbers(pagination)
    case 'offset':
      return offsets(pagination)
    case 'cursor':
      return tokens(pagination, pageReader(pagination.path, pagination.token, 'token', expressions))
    case 'next_url':
      return links(pageReader(pagination.path, pagination.url, 'url', expressions))
    case 'link_header':
      return { start() {}, after: ({ request, response }) => follow(request, nextLink(response.headers)) }
    case 'none':
      return { start() {}, after: () => null }
  }
}

type PageReader = (page: Page, as: 'text' | 'value') => Promise<unknown>

function pageReader(
  path: string | undefined,
  template: string | undefined,
  field: string,
  expressions: PageExpressions,
): PageReader {
  const where = `${expressions.at}.pagination`
  if (template !== undefined) return templateReader(template, `${where}.${field}`, expressions)
  if (path === undefined) throw new Error(`${where}: give path or ${field}`)
  return async ({ response }, as) => {
    const value = readPath(response.json, path)
    if (value === null || value === undefined || value === '') return undefined
    return as === 'value' && typeof value === 'number' ? value : String(value)
  }
}

function templateReader(text: string, where: string, expressions: PageExpressions): PageReader {
  const template = Template.parse(text)
  if ('error' in template) throw new Error(`${where}: ${template.error}`)
  return ({ response, raw }, as) => {
    const input: ExpressionInput = {
      ...expressions.input,
      response: response.json,
      headers: Object.fromEntries(response.headers),
      lastRecord: raw.at(-1),
    }
    return as === 'text' ? template.optionalText(input, where) : template.optionalValue(input, where)
  }
}

function follow(request: PageRequest, link: unknown) {
  return typeof link === 'string' && link ? copyRequest(request, new URL(link, request.url)) : null
}

function nextLink(headers: Headers) {
  const header = headers.get('link')
  for (const part of header?.split(',') ?? []) {
    const href = /<([^>]+)>\s*;\s*rel="?next"?/.exec(part)?.[1]
    if (href !== undefined) return href
  }
  return null
}

function pageNumbers(pagination: Extract<Pagination, { type: 'page' }>): Pager {
  let pageNumber = pagination.start
  return {
    start(req) {
      inject(req, pagination.in, pagination.param, pagination.start)
      if (pagination.sizeParam && pagination.size) {
        inject(req, pagination.in, pagination.sizeParam, pagination.size)
      }
    },
    after({ request, raw }) {
      const short = pagination.size ? raw.length < pagination.size : raw.length === 0
      if (short) return null
      const next = copyRequest(request)
      inject(next, pagination.in, pagination.param, ++pageNumber)
      return next
    },
  }
}

function offsets(pagination: Extract<Pagination, { type: 'offset' }>): Pager {
  let offset = 0
  return {
    start(req) {
      inject(req, pagination.in, pagination.param, 0)
      inject(req, pagination.in, pagination.limitParam, pagination.limit)
    },
    after({ request, raw }) {
      if (raw.length < pagination.limit) return null
      offset += raw.length
      const next = copyRequest(request)
      inject(next, pagination.in, pagination.param, offset)
      return next
    },
  }
}

function tokens(pagination: Extract<Pagination, { type: 'cursor' }>, read: PageReader): Pager {
  return {
    start() {},
    async after(page) {
      if (page.raw.length === 0) return null
      const token = await read(page, pagination.in === 'body' ? 'value' : 'text')
      if (token === undefined) return null
      const next = copyRequest(page.request)
      inject(next, pagination.in, pagination.param, token)
      return next
    },
  }
}

function links(read: PageReader): Pager {
  return {
    start() {},
    async after(page) {
      const link = await read(page, 'text')
      return follow(page.request, link)
    },
  }
}

const PAGED_BY_POSITION = new Set<Pagination['type']>(['page', 'offset'])

export class PageSequence {
  readonly first: PageRequest
  restarts = 0
  private readonly expressions: PageExpressions
  private pager: Pager
  private current: PageRequest
  private queryStart = true
  private inQuery = 0
  private lastKey: unknown
  private restartKey: unknown
  private readonly sent = new Set<string>()
  private readonly pagesRead = new Set<string>()

  constructor(private readonly options: PageSequenceOptions) {
    this.expressions = options.expressions ?? {
      input: { config: {}, secrets: {}, partition: {} },
      at: options.label,
    }
    this.pager = pagerFor(options.pagination, this.expressions)
    this.first = copyRequest(options.request)
    this.pager.start(this.first)
    this.current = this.first
    this.sent.add(requestDigest(this.first))
  }

  page(response: PageResponse, raw: unknown[]): PageStep {
    this.countKeys(raw)
    const repeated = this.repeatsEarlierPage(raw)
    const items = this.withoutRestartRecord(raw)
    const request = this.queryStart ? this.withLaterParams(this.current) : this.current
    const page = { request, response, raw }
    return { items, next: () => this.advance(page, repeated) }
  }

  private async advance(page: Page, repeated: boolean) {
    this.queryStart = false
    const next = await this.afterPage(page)
    if (next) {
      this.refuseLoop(next, repeated)
      this.current = next
    }
    return next
  }

  private repeatsEarlierPage(raw: unknown[]) {
    if (this.options.pagination.type === 'none') return false
    const remembersEveryPage = PAGED_BY_POSITION.has(this.options.pagination.type)
    if (raw.length === 0) {
      if (!remembersEveryPage) this.pagesRead.clear()
      return false
    }
    const records = pageRecordsFingerprint(raw)
    if (this.pagesRead.has(records)) return true
    if (!remembersEveryPage) this.pagesRead.clear()
    this.pagesRead.add(records)
    return false
  }

  private refuseLoop(next: PageRequest, repeated: boolean) {
    const label = this.options.label
    if (repeated) {
      throw new Error(
        `${label}: the API answered with the same records as an earlier page, so paging would loop. Check the ` +
          "stream's pagination parameter names against the API's docs; if the API stops paging at some depth, " +
          'split the read with keyset or incremental windows.',
      )
    }
    const request = requestDigest(next)
    if (this.sent.has(request)) {
      throw new Error(
        `${label}: the API gave a next-page token or URL it already gave, so paging would loop. ` +
          "Check that the stream's pagination reads the token or URL of the page after this one.",
      )
    }
    this.sent.add(request)
  }

  private withLaterParams(req: PageRequest) {
    const later = this.options.laterParams ?? {}
    if (Object.keys(later).length === 0) return req
    const copy = copyRequest(req)
    for (const [key, value] of Object.entries(later)) {
      if (value === null) copy.url.searchParams.delete(key)
      else copy.url.searchParams.set(key, value)
    }
    return copy
  }

  private async afterPage(page: Page) {
    if (this.lastPage(page.response)) return null
    const next = await this.pager.after(page)
    const keyset = this.options.keyset
    const passesCap = keyset !== undefined && this.inQuery + page.raw.length > keyset.cap
    if (!next || !passesCap) return next
    return this.restart(keyset)
  }

  private countKeys(raw: unknown[]) {
    const keyset = this.options.keyset
    if (!keyset) return
    this.inQuery += raw.length
    const last = raw.at(-1)
    if (last !== undefined) this.lastKey = readPath(last, keyset.key)
  }

  private withoutRestartRecord(raw: unknown[]) {
    const keyset = this.options.keyset
    if (!keyset) return raw
    return raw.filter((item) => !sameKey(readPath(item, keyset.key), this.restartKey))
  }

  private restart(keyset: Keyset) {
    const lastKey = this.lastKey
    if (lastKey === undefined || lastKey === null || sameKey(lastKey, this.restartKey)) {
      throw new Error(
        `${this.options.label}: the API stops after ${keyset.cap.toLocaleString()} records per query, and restarting ` +
          `from the last key made no progress: check that the records have keyset.key "${keyset.key}" and the request ` +
          'sorts by it ascending',
      )
    }
    const next = copyRequest(this.first)
    inject(next, keyset.in, keyset.param, keyset.in === 'body' ? lastKey : String(lastKey))
    this.pager = pagerFor(this.options.pagination, this.expressions)
    this.restartKey = lastKey
    this.queryStart = true
    this.inQuery = 0
    this.restarts++
    return next
  }

  private lastPage(response: PageResponse) {
    const pagination = this.options.pagination
    if (!('hasMorePath' in pagination) || pagination.hasMorePath === undefined) return false
    const hasMore = readPath(response.json, pagination.hasMorePath)
    return hasMore === false || hasMore === 'false'
  }
}
