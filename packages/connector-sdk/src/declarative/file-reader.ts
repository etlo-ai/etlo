import { errorMessage, parseResponseJson, type ArchiveLimits } from '../connector.ts'
import { csvRecordBatches, FileFormatError } from './csv-reader.ts'
import { jsonArrayRecordBatches } from './json-array-reader.ts'
import { FILE_PAGE_LINES, MAX_FILE_LINE_MB, type StreamSpec } from './spec.ts'
import { xmlRecordBatches } from './xml-reader.ts'
import { ByteBudget, isZipMagic, limitStreamBytes, ZIP_LIMITS, zipEntries, type Bytes } from './zip-reader.ts'

export type StreamFile = NonNullable<StreamSpec['file']>

interface FileRead {
  file: StreamFile
  label: string
  body: ReadableStream<Bytes>
  signal: AbortSignal
  archiveLimits?: ArchiveLimits
}

interface FileLine {
  text: string
  number: number
}

const GZIP_MAGIC = [0x1f, 0x8b] as const

const MAX_GZIP_DEPTH = 4

const NEWLINE = 0x0a

const MAX_LINE_BYTES = MAX_FILE_LINE_MB * 1024 * 1024

function fileUnit(format: StreamFile['format']) {
  switch (format) {
    case 'jsonl':
      return 'lines'
    case 'csv':
      return 'rows'
    case 'xml':
    case 'json_array':
      return 'records'
  }
}

export async function* filePages({
  file,
  label,
  body,
  signal,
  archiveLimits,
}: FileRead): AsyncGenerator<unknown[]> {
  const counter = { count: 0 }
  const unit = fileUnit(file.format)
  try {
    let page: unknown[] = []
    for await (const batch of fileRecordBatches(file, body, counter, signal, archiveLimits)) {
      page = yield* flushBatchPages(batch, page, signal)
    }
    if (page.length > 0) {
      signal.throwIfAborted()
      yield page
    }
  } catch (error) {
    if (signal.aborted) throw signal.reason
    if (error instanceof FileFormatError) throw new Error(`${label}: ${error.message}`, { cause: error })
    const message =
      `${label}: the file broke off after ${counter.count.toLocaleString('en')} ${unit} (${errorMessage(error)}); ` +
      'the next sync reads it again from the start.'
    throw new Error(message, { cause: error })
  }
}

async function* flushBatchPages(
  batch: unknown[],
  currentPage: unknown[],
  signal: AbortSignal,
): AsyncGenerator<unknown[], unknown[]> {
  let page = currentPage
  let at = 0
  while (at < batch.length) {
    if (page.length === 0 && batch.length - at >= FILE_PAGE_LINES) {
      signal.throwIfAborted()
      yield batch.slice(at, at + FILE_PAGE_LINES)
      at += FILE_PAGE_LINES
      continue
    }
    const take = Math.min(FILE_PAGE_LINES - page.length, batch.length - at)
    for (let i = 0; i < take; i++) page.push(batch[at + i])
    at += take
    if (page.length === FILE_PAGE_LINES) {
      signal.throwIfAborted()
      yield page
      page = []
    }
  }
  return page
}

async function* fileRecordBatches(
  file: StreamFile,
  body: ReadableStream<Bytes>,
  counter: { count: number },
  signal: AbortSignal,
  archiveLimits?: ArchiveLimits,
): AsyncGenerator<unknown[]> {
  const { first, replayed } = await peekStream(body, 4)
  const limits = archiveLimits ?? ZIP_LIMITS
  if (isZipMagic(first)) {
    const finalBudget = new ByteBudget(limits.maxUncompressedBytes, 'ZIP archive')
    for await (const entry of zipEntries(replayed, { entry: file.entry, limits, signal })) {
      const gunzipped = await unwrapGzip(entry.stream)
      const bounded = limitStreamBytes(gunzipped, finalBudget, signal)
      yield* readEntryBatches(file, entry.name, bounded, counter, signal)
    }
    return
  }
  const stream = isGzipMagic(first)
    ? limitStreamBytes(
        replayed.pipeThrough(new DecompressionStream('gzip')),
        new ByteBudget(limits.maxUncompressedBytes, 'gzip file'),
        signal,
      )
    : replayed
  yield* formatBatches(file, stream, counter, signal)
}

async function* readEntryBatches(
  file: StreamFile,
  entryName: string,
  stream: ReadableStream<Bytes>,
  counter: { count: number },
  signal: AbortSignal,
): AsyncGenerator<unknown[]> {
  try {
    yield* formatBatches(file, stream, counter, signal)
  } catch (error) {
    if (error instanceof FileFormatError && !error.message.startsWith('ZIP archive')) {
      throw new FileFormatError(`entry "${entryName}": ${error.message}`, { cause: error })
    }
    throw error
  }
}

async function* formatBatches(
  file: StreamFile,
  stream: ReadableStream<Bytes>,
  counter: { count: number },
  signal: AbortSignal,
): AsyncGenerator<unknown[]> {
  switch (file.format) {
    case 'jsonl':
      yield* jsonlRecordBatches(stream, counter, signal)
      return
    case 'csv':
      yield* csvRecordBatches(stream, file, counter, signal)
      return
    case 'xml':
      yield* xmlRecordBatches(stream, file, counter, signal)
      return
    case 'json_array':
      yield* jsonArrayRecordBatches(stream, file, counter, signal)
      return
  }
}

async function* jsonlRecordBatches(
  stream: ReadableStream<Bytes>,
  counter: { count: number },
  signal: AbortSignal,
): AsyncGenerator<unknown[]> {
  const lines = new LineSplitter(counter)
  const reader = stream.getReader()
  try {
    for (;;) {
      signal.throwIfAborted()
      const next = await reader.read()
      if (next.done) break
      const batch = parseJsonLines(lines.push(next.value))
      if (batch.length > 0) yield batch
    }
    signal.throwIfAborted()
    const batch = parseJsonLines(lines.end())
    if (batch.length > 0) yield batch
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function parseJsonLines(lines: FileLine[]): unknown[] {
  const batch: unknown[] = []
  for (const line of lines) {
    const record = parsedJsonLine(line)
    if (record !== undefined) batch.push(record)
  }
  return batch
}

function parsedJsonLine({ text: line, number }: FileLine) {
  if (line.trim() === '') return undefined
  try {
    return parseResponseJson(line)
  } catch {
    const shown = line.length > 80 ? `${line.slice(0, 80)}…` : line
    throw new FileFormatError(`line ${number.toLocaleString('en')} of the file isn't JSON: ${shown}`)
  }
}

function isGzipMagic(bytes: Uint8Array): boolean {
  return bytes.length >= GZIP_MAGIC.length && GZIP_MAGIC.every((byte, i) => bytes[i] === byte)
}

async function unwrapGzip(stream: ReadableStream<Bytes>): Promise<ReadableStream<Bytes>> {
  let current = stream
  for (let level = 0; level < MAX_GZIP_DEPTH; level++) {
    const { first, replayed } = await peekStream(current, GZIP_MAGIC.length)
    if (!isGzipMagic(first)) return replayed
    current = replayed.pipeThrough(new DecompressionStream('gzip'))
  }
  return current
}

async function peekStream(body: ReadableStream<Bytes>, minBytes: number) {
  const reader = body.getReader()
  const head: Bytes[] = []
  let headBytes = 0
  let ended = false
  while (headBytes < minBytes && !ended) {
    const chunk = await reader.read()
    if (chunk.done) {
      ended = true
    } else {
      head.push(chunk.value)
      headBytes += chunk.value.length
    }
  }
  const replayed = new ReadableStream<Bytes>({
    start(controller) {
      for (const chunk of head) controller.enqueue(chunk)
      if (ended) controller.close()
    },
    async pull(controller) {
      const chunk = await reader.read()
      if (chunk.done) controller.close()
      else controller.enqueue(chunk.value)
    },
    cancel: (reason) => reader.cancel(reason),
  })
  return { first: concatenated(head, headBytes), replayed }
}

class LineSplitter {
  private held: Uint8Array[] = []
  private heldBytes = 0
  private lineNumber = 0
  private readonly decoder = new TextDecoder()

  constructor(private readonly counter: { count: number }) {}

  push(chunk: Uint8Array) {
    const lines: FileLine[] = []
    let start = 0
    for (let end = chunk.indexOf(NEWLINE); end !== -1; end = chunk.indexOf(NEWLINE, start)) {
      lines.push(this.line(chunk.subarray(start, end)))
      start = end + 1
    }
    this.hold(chunk.subarray(start))
    return lines
  }

  end() {
    return this.heldBytes > 0 ? [this.line(new Uint8Array(0))] : []
  }

  private line(tail: Uint8Array) {
    let bytes: Uint8Array
    if (this.heldBytes === 0) {
      this.refuseLong(tail.length)
      bytes = tail
    } else {
      this.refuseLong(this.heldBytes + tail.length)
      this.held.push(tail)
      bytes = concatenated(this.held, this.heldBytes + tail.length)
      this.held = []
      this.heldBytes = 0
    }
    this.lineNumber++
    this.counter.count++
    const text = this.decoder.decode(bytes)
    return { text: text.endsWith('\r') ? text.slice(0, -1) : text, number: this.lineNumber }
  }

  private hold(rest: Uint8Array) {
    if (rest.length === 0) return
    this.refuseLong(this.heldBytes + rest.length)
    this.held.push(rest)
    this.heldBytes += rest.length
  }

  private refuseLong(bytes: number) {
    if (bytes <= MAX_LINE_BYTES) return
    const number = (this.lineNumber + 1).toLocaleString('en')
    throw new FileFormatError(
      `line ${number} of the file is longer than ${MAX_FILE_LINE_MB} MB, the most a line may hold`,
    )
  }
}

function concatenated(chunks: Uint8Array[], bytes: number) {
  const [only] = chunks
  if (chunks.length === 1 && only) return only
  const joined = new Uint8Array(bytes)
  let at = 0
  for (const chunk of chunks) {
    joined.set(chunk, at)
    at += chunk.length
  }
  return joined
}
