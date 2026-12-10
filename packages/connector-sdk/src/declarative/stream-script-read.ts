import type { z } from 'zod'
import { MAX_RETRY_AFTER_MS, withDisplayUrls, type Partition } from '../connector.ts'
import { formatDuration } from '../duration.ts'
import type { StreamFile } from './file-reader.ts'
import type { CursorValue } from './partition-cursor.ts'
import type { RecordWindow } from './request-builder.ts'
import type { DiscoveredContext } from './run-tables.ts'
import { scriptFileSchema } from './spec-records.ts'

type ScriptTarget = { type: 'path'; path: string } | { type: 'url'; url: URL }

type ScriptBody = Record<string, unknown>

const MAX_SCRIPT_WAIT_MS = MAX_RETRY_AFTER_MS

export const SCRIPT_CALLS_BETWEEN_PAGES = 10_000

const FILE_FORMATS = ['jsonl', 'csv', 'xml', 'json_array'] as const

export type ScriptedCall = ScriptedGet | ScriptedPost

interface ScriptedGet extends ScriptedRequest {
  method: 'GET'
}

interface ScriptedPost extends ScriptedRequest {
  method: 'POST'
  body: ScriptBody | undefined
}

interface ScriptedRequest {
  target: ScriptTarget
  params: Record<string, string[]>
  headers: Record<string, string>
}

export interface ScriptedFileCall {
  target: ScriptTarget
  file: StreamFile
  headers: Record<string, string>
}

export interface ScriptResponse {
  status: number
  headers: Record<string, string>
  body: unknown
}

interface ScriptRead {
  config: Record<string, unknown>
  partition: Partition
  window: RecordWindow | null
  cursor: CursorValue | null
  discovered: DiscoveredContext
}

export interface ScriptFileStream {
  pages: AsyncGenerator<unknown[], void, undefined>
  abort: () => void
}

export interface ScriptPagesOptions {
  file: string
  source: string
  label: string
  read: ScriptRead
  send: (call: ScriptedCall) => Promise<ScriptResponse>
  streamFile: (call: ScriptedFileCall) => ScriptFileStream
  wait: (ms: number) => Promise<void>
  log: (message: string) => void
  mask: (text: string) => string
}

type ScriptFunction = (argument: ScriptArgument) => AsyncGenerator<unknown, unknown, undefined>

interface ScriptArgument extends ScriptRead {
  request: (method: unknown, path: unknown, options?: unknown) => Promise<ScriptResponse>
  file: (urlOrPath: unknown, options?: unknown) => AsyncGenerator<unknown[], void, undefined>
  wait: (ms: unknown) => Promise<void>
  log: (message: unknown) => void
}

export async function* scriptPages(options: ScriptPagesOptions): AsyncGenerator<unknown, void, undefined> {
  const { run, url } = await loadedScript(options)
  const handed = new WeakSet<object>()
  const markHanded = (error: unknown) => {
    if (typeof error === 'object' && error !== null) handed.add(error)
  }
  const handing = async <T>(work: () => T | Promise<T>): Promise<Awaited<T>> => {
    try {
      return await work()
    } catch (error) {
      markHanded(error)
      throw error
    }
  }
  const openFiles = new Set<() => Promise<void>>()
  const streamFile = (
    urlOrPath: unknown,
    callOptions?: unknown,
  ): AsyncGenerator<unknown[], void, undefined> => {
    let call: ScriptedFileCall
    try {
      call = scriptedFileCall(options, urlOrPath, callOptions)
    } catch (error) {
      markHanded(error)
      throw error
    }
    let started: Promise<AsyncIterator<unknown[]>> | undefined
    let activeIter: AsyncIterator<unknown[]> | undefined
    let abortStream: (() => void) | undefined
    let closed = false
    const close = async () => {
      if (closed) return
      closed = true
      openFiles.delete(close)
      abortStream?.()
      const current = activeIter
      if (current) await current.return?.().catch(() => {})
    }
    openFiles.add(close)
    const ensure = () => {
      if (!started) {
        started = handing(() => options.streamFile(call)).then((stream) => {
          abortStream = stream.abort
          const iter = stream.pages[Symbol.asyncIterator]()
          activeIter = iter
          if (closed) {
            stream.abort()
            void iter.return?.().catch(() => {})
          }
          return iter
        })
      }
      return started
    }
    const iterator: AsyncGenerator<unknown[], void, undefined> = {
      [Symbol.asyncIterator]() {
        return iterator
      },
      [Symbol.asyncDispose]() {
        return close()
      },
      async next() {
        if (closed) return { value: undefined, done: true }
        const iter = await ensure()
        if (closed) return { value: undefined, done: true }
        const step = await handing(() => iter.next())
        if (step.done) {
          await close()
          return { value: undefined, done: true }
        }
        return { value: step.value, done: false }
      },
      async return(value) {
        await close()
        return { value: value as void, done: true }
      },
      async throw(error) {
        await close()
        throw error
      },
    }
    return iterator
  }
  try {
    yield* run({
      ...structuredClone(options.read),
      request: (method, path, callOptions) =>
        handing(() => options.send(scriptedCall(options, method, path, callOptions))),
      file: streamFile,
      wait: (ms) => handing(() => options.wait(waitMs(options, ms))),
      log: (message) => options.log(String(message)),
    })
  } catch (error) {
    if (typeof error === 'object' && error !== null && handed.has(error)) throw error
    throw thrownByScript(options, url, error)
  } finally {
    for (const close of openFiles) await close()
  }
}

function thrownByScript({ file, label, mask }: ScriptPagesOptions, url: string, thrown: unknown) {
  const message = thrown instanceof Error ? thrown.message : String(thrown)
  const line = thrown instanceof Error ? lineIn(thrown.stack ?? '', url) : null
  const at = line === null ? file : `${file}:${line}`
  return new Error(mask(`${label}: ${at}: ${withDisplayUrls(message)}`))
}

function lineIn(stack: string, url: string): number | null {
  const at = stack.indexOf(`${url}:`)
  if (at === -1) return null
  const line = /^\d+/.exec(stack.slice(at + url.length + 1))
  return line ? Number(line[0]) : null
}

interface LoadedScript {
  run: ScriptFunction
  url: string
}

async function loadedScript({ file, source, label }: ScriptPagesOptions): Promise<LoadedScript> {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  let loaded: { default?: unknown }
  try {
    loaded = (await import(url)) as { default?: unknown }
  } finally {
    URL.revokeObjectURL(url)
  }
  if (typeof loaded.default !== 'function') {
    throw new Error(
      `${label}: ${file} exports no function; a script default-exports one async generator function`,
    )
  }
  return { run: loaded.default as ScriptFunction, url }
}

const SENT_METHODS: readonly ScriptedCall['method'][] = ['GET', 'POST']

const isSentMethod = (method: unknown): method is ScriptedCall['method'] =>
  SENT_METHODS.some((sent) => sent === method)

const isPlainObject = (value: unknown): value is ScriptBody =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype

function scriptedCall(
  { file, label }: ScriptPagesOptions,
  method: unknown,
  path: unknown,
  options: unknown = {},
): ScriptedCall {
  const where = `${label}: ${file}: request`
  if (typeof method !== 'string' || !/^[A-Za-z]+$/.test(method)) {
    const got = typeof method === 'string' ? `; it got ${method}` : ''
    throw new Error(
      `${where}: its first argument is the method as text, e.g. request('GET', '/items', { params: { page: 2 } })${got}`,
    )
  }
  if (!isSentMethod(method)) {
    throw new Error(
      `${where}: a script sends GET, and POST to a path the stream's posts lists; ${String(method)} is refused`,
    )
  }
  if (typeof options !== 'object' || options === null) {
    throw new Error(`${where}: its third argument is an object, e.g. { params: { page: 2 } }`)
  }
  const { params, headers, body } = options as { params?: unknown; headers?: unknown; body?: unknown }
  const sent = {
    target: scriptTarget(where, path),
    params: paramsOf(where, params ?? {}),
    headers: headersOf(where, headers ?? {}),
  }
  if (method === 'POST') return { ...sent, method, body: bodyOf(where, body) }
  if (body !== undefined) throw new Error(`${where}: a GET sends no body; send params, or POST the body`)
  return { ...sent, method }
}

function bodyOf(where: string, body: unknown): ScriptBody | undefined {
  if (body === undefined || isPlainObject(body)) return body
  throw new Error(`${where}: body is an object, sent as JSON, e.g. { body: { report: 'daily' } }`)
}

function scriptTarget(where: string, path: unknown): ScriptTarget {
  const fix = "give a path on the connector's base URL, e.g. '/items', or a full URL the API returned"
  if (typeof path !== 'string') throw new Error(`${where}: its path is ${typeof path}; ${fix}`)
  if (path.startsWith('/')) return { type: 'path', path }
  const url = URL.parse(path)
  if (url && (url.protocol === 'https:' || url.protocol === 'http:')) return { type: 'url', url }
  throw new Error(
    `${where}: "${withDisplayUrls(path)}" is neither a path starting with / nor an http(s) URL; ${fix}`,
  )
}

function scriptedFileCall(
  { file, label }: ScriptPagesOptions,
  urlOrPath: unknown,
  options: unknown,
): ScriptedFileCall {
  const where = `${label}: ${file}: file`
  const target = scriptTarget(where, urlOrPath)
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new Error(`${where}: its second argument is an options object with format, e.g. { format: 'csv' }`)
  }
  const { requestHeaders, ...rest } = options as Record<string, unknown>
  const headers = requestHeaders === undefined ? {} : headersOf(where, requestHeaders, 'requestHeaders')
  const parsed = scriptFileSchema.safeParse(rest)
  if (!parsed.success) throw new Error(fileOptionsError(where, rest, parsed.error))
  if (parsed.data.format === 'csv' && parsed.data.skipHeader && parsed.data.headers === true) {
    throw new Error(
      `${where}: skipHeader skips a header row only when headers lists the replacement column names; ` +
        'pass an array for headers, or remove skipHeader',
    )
  }
  return { target, file: parsed.data, headers }
}

function fileOptionsError(where: string, input: Record<string, unknown>, error: z.ZodError): string {
  if (isPlainObject(input.headers)) {
    return `${where}: headers is for CSV column names (true or a list of names); pass HTTP request headers in requestHeaders instead`
  }
  if (
    typeof input.format !== 'string' ||
    !FILE_FORMATS.includes(input.format as (typeof FILE_FORMATS)[number])
  ) {
    const allowed = FILE_FORMATS.map((f) => `"${f}"`).join(', ')
    return `${where}: format must be one of ${allowed}`
  }
  const [issue] = error.issues
  if (!issue) return `${where}: invalid file options`
  const path = issue.path.length > 0 ? `${issue.path.join('.')}: ` : ''
  return `${where}: ${path}${issue.message}`
}

type ParamValue = string | number | boolean

const isParamValue = (value: unknown): value is ParamValue =>
  typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'

function paramsOf(where: string, params: unknown): Record<string, string[]> {
  if (typeof params !== 'object' || params === null) {
    throw new Error(`${where}: params is an object of names to values, e.g. { page: 2 }`)
  }
  const sent: Record<string, string[]> = {}
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue
    const values: unknown[] = Array.isArray(value) ? value : [value]
    if (!values.every(isParamValue)) {
      throw new Error(`${where}: params.${name} is a text, a number, a boolean or a list of them`)
    }
    sent[name] = values.map(String)
  }
  return sent
}

function headersOf(where: string, headers: unknown, field = 'headers'): Record<string, string> {
  if (typeof headers !== 'object' || headers === null || Array.isArray(headers)) {
    throw new Error(`${where}: ${field} is an object of names to text, e.g. { 'x-version': '2' }`)
  }
  const sent: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string') throw new Error(`${where}: ${field}.${name} is text`)
    sent[name] = value
  }
  return sent
}

function waitMs({ file, label }: ScriptPagesOptions, ms: unknown): number {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new Error(`${label}: ${file}: wait takes milliseconds, a number of 0 or more, e.g. wait(5000)`)
  }
  if (ms > MAX_SCRIPT_WAIT_MS) {
    const most = formatDuration(MAX_SCRIPT_WAIT_MS)
    throw new Error(
      `${label}: ${file}: wait(${ms}) is longer than ${most}, the most one wait may be; wait in steps of ${most} or less`,
    )
  }
  return ms
}
