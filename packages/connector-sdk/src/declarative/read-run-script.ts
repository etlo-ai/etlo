import { redact, waitFor, withDisplayUrls, type ConnectorContext, type Partition } from '../connector.ts'
import { filePages } from './file-reader.ts'
import { PageLimitError, skipAfterPages, type PageReadOptions, type PageSource } from './read-run-helpers.ts'
import type { ReadTransport } from './read-run-transport.ts'
import type { RecordMapper } from './record-mapper.ts'
import type { RequestScope, ScriptedRequest } from './request-builder.ts'
import type { RunTables } from './run-tables.ts'
import type { StreamSpec } from './spec.ts'
import {
  SCRIPT_CALLS_BETWEEN_PAGES,
  scriptPages,
  type ScriptedCall,
  type ScriptedFileCall,
  type ScriptFileStream,
  type ScriptResponse,
} from './stream-script-read.ts'

const MAX_PAGES = 10_000

function requireListedPost(stream: StreamSpec, label: string, { request, host }: ScriptedRequest) {
  const { url } = request
  if (host === 'other') {
    throw new Error(
      `${label}: ${stream.script}: request: POST ${url.origin}${url.pathname} goes to another origin than the base URL's (scheme, host and port); ` +
        "a script POSTs only to the connector's base URL, so give a path on it, or read that URL with GET",
    )
  }
  const listed = (stream.posts ?? []).map((post) => post.path)
  if (listed.includes(url.pathname)) return
  const list = listed.length === 0 ? 'the stream lists none' : `the stream lists ${listed.join(', ')}`
  throw new Error(
    `${label}: ${stream.script}: request: POST ${url.pathname} isn't in the stream's posts (${list}); ` +
      `add { "path": "${url.pathname}", "reads": "<what it reads>" } to posts if it only reads, or read it with GET`,
  )
}

export class ScriptedPageReader {
  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly transport: ReadTransport,
    private readonly records: RecordMapper,
  ) {}

  async *read(
    stream: StreamSpec,
    file: string,
    partition: Partition,
    label: string,
    options: PageReadOptions,
  ): PageSource {
    const { ctx } = this
    const window = options.read?.window
    const maxPages = stream.maxPages ?? MAX_PAGES
    let callsSincePage = 0
    const counted = () => {
      if (++callsSincePage <= SCRIPT_CALLS_BETWEEN_PAGES) return
      throw new PageLimitError(
        `${label}: ${file} made ${SCRIPT_CALLS_BETWEEN_PAGES.toLocaleString('en')} requests and waits without yielding a page, ` +
          'so it may be looping; check when it yields.',
      )
    }
    const scope = this.tables.scopeOf(stream.name)
    const discovered = scope.discovered ?? { fields: [] }
    const pages = scriptPages({
      file,
      source: this.scriptText(stream, file),
      label,
      read: {
        config: this.tables.templates.input(ctx, partition).config,
        partition,
        window: window ?? null,
        cursor: options.read?.since ?? null,
        discovered,
      },
      send: (call) => {
        counted()
        return this.scriptRequest(stream, label, partition, call, scope)
      },
      streamFile: (call) => this.scriptFile(stream, label, call, counted),
      wait: async (ms) => {
        ctx.signal.throwIfAborted()
        counted()
        await waitFor(ctx, ms, `a wait in ${file}`)
      },
      log: (message) => ctx.log(redact(withDisplayUrls(`${label}: ${message}`), ctx.secrets)),
      mask: (text) => redact(text, ctx.secrets),
    })
    let pagesRead = 0
    try {
      for await (const page of pages) {
        ctx.signal.throwIfAborted()
        callsSincePage = 0
        if (pagesRead >= maxPages) {
          throw new PageLimitError(
            `${label}: ${file} yielded more pages than ${maxPages.toLocaleString()}. The script may be looping ` +
              "(check when it returns), or raise the stream's maxPages.",
          )
        }
        yield await this.records.raw(stream, label, {
          partition,
          window,
          response: { json: page, headers: new Headers() },
        })
        pagesRead++
      }
    } catch (error) {
      ctx.signal.throwIfAborted()
      throw skipAfterPages(error, label, pagesRead)
    }
  }

  private scriptText(stream: StreamSpec, file: string) {
    const unloadable = this.tables.unloadableScripts.get(stream.name)
    if (unloadable !== undefined) throw new Error(unloadable)
    const source = this.tables.scripts[file]
    if (source === undefined) throw new Error(`streams.${stream.name}: script ${file} was not loaded`)
    return source
  }

  private async scriptRequest(
    stream: StreamSpec,
    label: string,
    partition: Partition,
    call: ScriptedCall,
    scope: RequestScope,
  ): Promise<ScriptResponse> {
    this.ctx.signal.throwIfAborted()
    const built = await this.tables.requests.scripted(this.ctx, stream, partition, call, scope)
    if (call.method === 'POST') requireListedPost(stream, label, built)
    const response = await this.transport.fetchBatch(stream, label, built, call.method)
    return { status: response.status, headers: Object.fromEntries(response.headers), body: response.json }
  }

  private scriptFile(
    stream: StreamSpec,
    label: string,
    call: ScriptedFileCall,
    counted: () => void,
  ): ScriptFileStream {
    this.ctx.signal.throwIfAborted()
    counted()
    const callAbort = new AbortController()
    const signal = AbortSignal.any([this.ctx.signal, callAbort.signal])
    return {
      pages: this.streamScriptFile(stream, label, call, callAbort, signal),
      abort: () => callAbort.abort(),
    }
  }

  private async *streamScriptFile(
    stream: StreamSpec,
    label: string,
    call: ScriptedFileCall,
    callAbort: AbortController,
    signal: AbortSignal,
  ): AsyncGenerator<unknown[], void, undefined> {
    let iter: AsyncIterator<unknown[]> | undefined
    let body: ReadableStream<Uint8Array<ArrayBuffer>> | undefined
    try {
      const built = await this.tables.requests.scriptedFile(this.ctx, call)
      const response = await this.transport.fetchScriptFile(stream, built, signal)
      body = response.body
      iter = filePages({
        file: call.file,
        label,
        body,
        signal,
        archiveLimits: this.ctx.archiveLimits,
      })[Symbol.asyncIterator]()
      for (;;) {
        const next = await iter.next()
        if (next.done) return
        this.ctx.signal.throwIfAborted()
        yield next.value
      }
    } catch (error) {
      if (callAbort.signal.aborted && !this.ctx.signal.aborted) return
      throw error
    } finally {
      callAbort.abort()
      await iter?.return?.().catch(() => {})
      if (body && !body.locked) await body.cancel().catch(() => {})
    }
  }
}
