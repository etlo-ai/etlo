import { HttpError, type ConnectorContext, type Partition } from '../connector.ts'
import type { ExportJobRunner, PreparedExport } from './export-job.ts'
import { filePages, type StreamFile } from './file-reader.ts'
import type { PageResponse } from './page-sequence.ts'
import { skipAfterPages, type PageSource } from './read-run-helpers.ts'
import type { ReadTransport } from './read-run-transport.ts'
import type { BuiltRequest, ExportResult, RequestScope } from './request-builder.ts'
import type { RunTables } from './run-tables.ts'
import type { StreamSpec } from './spec.ts'

type NamedFile =
  | { kind: 'url'; label: string; partition: Partition; url: string }
  | { kind: 'urls'; label: string; partition: Partition; urls: string }

interface FileReadOptions {
  prepared: PreparedExport | undefined
  buildFirst: () => Promise<BuiltRequest>
}

interface RefreshedFiles {
  urls: URL[]
  headers: Record<string, string>
}

type RefreshFileUrls = () => Promise<RefreshedFiles | null>

function isExpiredUrlError(error: unknown): error is HttpError {
  return error instanceof HttpError && (error.status === 401 || error.status === 403)
}

function namedFileOf(file: StreamFile, label: string, partition: Partition): NamedFile | undefined {
  if (file.url !== undefined) return { kind: 'url', label, partition, url: file.url }
  if (file.urls !== undefined) return { kind: 'urls', label, partition, urls: file.urls }
  return undefined
}

function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !URL.canParse(value)) return null
  const address = new URL(value)
  return address.protocol === 'http:' || address.protocol === 'https:' ? address : null
}

function describeValue(value: unknown): string {
  if (value === undefined) return 'nothing'
  if (value === null) return 'null'
  if (typeof value === 'string') return 'a string'
  if (typeof value === 'number') return 'a number'
  if (typeof value === 'boolean') return 'a boolean'
  return 'an object'
}

export class FilePageReader {
  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly transport: ReadTransport,
    private readonly exportJob: ExportJobRunner,
  ) {}

  async read(
    stream: StreamSpec,
    file: StreamFile,
    partition: Partition,
    label: string,
    { prepared, buildFirst }: FileReadOptions,
  ): Promise<PageSource> {
    if (prepared && stream.path === undefined) {
      return this.exported(stream, file, partition, label, prepared)
    }
    const first = await buildFirst()
    return this.downloaded(stream, file, partition, label, first, buildFirst, prepared?.result)
  }

  private async *exported(
    stream: StreamSpec,
    file: StreamFile,
    partition: Partition,
    label: string,
    prepared: PreparedExport,
  ): PageSource {
    const named = namedFileOf(file, label, partition)
    if (!named) return
    const scope = this.tables.scopeOf(stream.name, { exported: prepared.result })
    const urls = await this.resolveFileUrls(stream, named, undefined, scope)
    if (urls.length === 0) return
    const headers = await this.tables.requests.streamHeaders(this.ctx, stream, partition, scope)
    const refresh: RefreshFileUrls = () => this.refreshExported(stream, named, prepared)
    yield* this.streamFileUrls(stream, file, label, urls, headers, refresh)
  }

  private async *downloaded(
    stream: StreamSpec,
    file: StreamFile,
    partition: Partition,
    label: string,
    first: BuiltRequest,
    buildFirst: () => Promise<BuiltRequest>,
    exported?: ExportResult,
  ): PageSource {
    await this.transport.throttle(stream)
    const named = namedFileOf(file, label, partition)
    if (!named) {
      const response = await this.transport.requestedFile(stream, first)
      yield* filePages({
        file,
        label,
        body: response.body,
        signal: this.ctx.signal,
        archiveLimits: this.ctx.archiveLimits,
      })
      return
    }
    const scope = this.tables.scopeOf(stream.name, { exported })
    const urls = await this.namedFiles(stream, named, first, scope)
    const refresh: RefreshFileUrls = async () => {
      await this.transport.throttle(stream)
      const freshFirst = await buildFirst()
      const freshUrls = await this.namedFiles(stream, named, freshFirst, scope)
      return { urls: freshUrls, headers: freshFirst.headers }
    }
    yield* this.streamFileUrls(stream, file, label, urls, first.headers, refresh)
  }

  private async refreshExported(
    stream: StreamSpec,
    named: NamedFile,
    prepared: PreparedExport,
  ): Promise<RefreshedFiles | null> {
    const outcome = await this.exportJob.refreshPoll(
      stream,
      prepared.spec,
      named.label,
      named.partition,
      prepared.pollScope,
    )
    if (outcome === null) return null
    if (outcome.kind === 'empty') return { urls: [], headers: {} }
    const freshScope = this.tables.scopeOf(stream.name, { exported: outcome.result })
    const freshUrls = await this.resolveFileUrls(stream, named, undefined, freshScope)
    const freshHeaders = await this.tables.requests.streamHeaders(
      this.ctx,
      stream,
      named.partition,
      freshScope,
    )
    return { urls: freshUrls, headers: freshHeaders }
  }

  private async namedFiles(
    stream: StreamSpec,
    named: NamedFile,
    first: BuiltRequest,
    scope: RequestScope,
  ): Promise<URL[]> {
    const response = await this.transport.fetchPage(stream, named.label, first)
    return this.resolveFileUrls(stream, named, response, scope)
  }

  private async resolveFileUrls(
    stream: StreamSpec,
    named: NamedFile,
    response: PageResponse | undefined,
    scope: RequestScope,
  ): Promise<URL[]> {
    if (named.kind === 'url') {
      const address = await this.fileUrl(stream, named, response, scope)
      return address ? [address] : []
    }
    return this.fileUrls(stream, named, response, scope)
  }

  private fileInput(partition: Partition, response: PageResponse | undefined, scope: RequestScope) {
    const base = this.tables.templates.input(this.ctx, partition, scope)
    if (!response) return base
    return {
      ...base,
      response: response.json,
      headers: Object.fromEntries(response.headers),
    }
  }

  private async fileUrl(
    stream: StreamSpec,
    { label, partition, url }: Extract<NamedFile, { kind: 'url' }>,
    response: PageResponse | undefined,
    scope: RequestScope,
  ): Promise<URL | null> {
    const { templates } = this.tables
    const input = this.fileInput(partition, response, scope)
    const rendered = await templates.compute(url, `streams.${stream.name}.file.url`, input)
    const failed = (what: string) =>
      new Error(`${label}: its file.url "${url}" ${what}; check where the response names its file`)
    if (rendered === undefined || rendered === null || rendered === '') {
      if (stream.export?.emptyOnMissingUrl) return null
      throw failed('rendered nothing')
    }
    const address = parseHttpUrl(rendered)
    if (!address) {
      throw failed("rendered something that isn't an http or https address")
    }
    return address
  }

  private async fileUrls(
    stream: StreamSpec,
    { label, partition, urls }: Extract<NamedFile, { kind: 'urls' }>,
    response: PageResponse | undefined,
    scope: RequestScope,
  ): Promise<URL[]> {
    const { templates } = this.tables
    const input = this.fileInput(partition, response, scope)
    const rendered = await templates.compute(urls, `streams.${stream.name}.file.urls`, input)
    const failed = (what: string) =>
      new Error(`${label}: its file.urls "${urls}" ${what}; check where the response lists its files`)
    if (!Array.isArray(rendered)) {
      throw failed(
        `did not evaluate to a list of addresses (got ${describeValue(rendered)}); wrap a path in [ ] if it can yield one item`,
      )
    }
    return rendered.map((entry, index) => {
      const address = parseHttpUrl(entry)
      if (!address) throw failed(`entry ${index + 1} isn't an http or https address`)
      return address
    })
  }

  private async *streamFileUrls(
    stream: StreamSpec,
    file: StreamFile,
    label: string,
    initialUrls: URL[],
    initialHeaders: Record<string, string>,
    refresh: RefreshFileUrls,
  ): PageSource {
    let pagesRead = 0
    let urls = initialUrls
    let headers = initialHeaders
    let refreshed = false
    try {
      for (let index = 0; index < urls.length; index++) {
        this.ctx.signal.throwIfAborted()
        const fetched = await this.fetchFileWithRefresh(
          stream,
          label,
          urls,
          headers,
          index,
          refreshed,
          refresh,
        )
        if (fetched.kind === 'empty') return
        urls = fetched.urls
        headers = fetched.headers
        refreshed = fetched.refreshed
        for await (const page of filePages({
          file,
          label,
          body: fetched.response.body,
          signal: this.ctx.signal,
          archiveLimits: this.ctx.archiveLimits,
        })) {
          pagesRead++
          yield page
        }
      }
    } catch (error) {
      throw skipAfterPages(error, label, pagesRead)
    }
  }

  private async fetchFileWithRefresh(
    stream: StreamSpec,
    label: string,
    urls: URL[],
    headers: Record<string, string>,
    index: number,
    refreshed: boolean,
    refresh: RefreshFileUrls,
  ) {
    const url = urls[index]
    if (!url) return { kind: 'empty' as const }
    try {
      const response = await this.transport.fetchFile(stream, url, headers)
      return { kind: 'ok' as const, response, urls, headers, refreshed }
    } catch (error) {
      if (refreshed || !isExpiredUrlError(error)) throw error
      this.ctx.log(`${label}: download URL answered HTTP ${error.status}; refreshing once`)
      const fresh = await refresh()
      if (!fresh) throw error
      if (fresh.urls.length === 0 && index === 0) return { kind: 'empty' as const }
      const freshUrl = fresh.urls[index]
      if (!freshUrl) throw error
      const response = await this.transport.fetchFile(stream, freshUrl, fresh.headers)
      return { kind: 'ok' as const, response, urls: fresh.urls, headers: fresh.headers, refreshed: true }
    }
  }
}
