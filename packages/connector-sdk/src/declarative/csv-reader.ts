import type Papa from 'papaparse'
import { MAX_FILE_LINE_MB, type StreamSpec } from './spec.ts'

export type CsvStreamFile = Extract<NonNullable<StreamSpec['file']>, { format: 'csv' }>

type Bytes = Uint8Array<ArrayBuffer>
type Listener = (...args: unknown[]) => void

const SLICE_BYTES = 64 * 1024
const MAX_ROW_BYTES = MAX_FILE_LINE_MB * 1024 * 1024

export class FileFormatError extends Error {}

export function charUtf8Bytes(code: number): number {
  if (code < 0x80) return 1
  if (code < 0x800) return 2
  if (code >= 0xd800 && code <= 0xdfff) return 2
  return 3
}

class TextSource {
  readonly readable = true
  private readonly listeners = new Map<string, Listener[]>()

  read() {
    return null
  }

  pause() {}

  resume() {}

  on(event: string, listener: Listener) {
    const list = this.listeners.get(event) ?? []
    list.push(listener)
    this.listeners.set(event, list)
    return this
  }

  removeListener(event: string, listener: Listener) {
    const list = this.listeners.get(event)
    if (!list) return this
    const at = list.indexOf(listener)
    if (at !== -1) list.splice(at, 1)
    return this
  }

  push(chunk: string) {
    this.emit('data', chunk)
  }

  end() {
    this.emit('end')
  }

  private emit(event: string, ...args: unknown[]) {
    const list = this.listeners.get(event)
    if (!list) return
    for (const listener of list.slice()) listener(...args)
  }
}

class CsvParser {
  private readonly source = new TextSource()
  private readonly nullSet: Set<string> | undefined
  private parser: Papa.Parser | undefined
  private columns: string[] | undefined
  private headerSkipped: boolean
  private skippedRows = 0
  private rowNumber = 0
  private prefix = ''
  private started = false
  private pendingCr = false
  private totalCharsFed = 0
  private lastCursor = 0
  private currentSlice = ''
  private currentSliceStart = 0
  private heldBytes = 0
  private heldHasContent = false
  private hasProtoColumn = false
  private pending: Record<string, unknown>[] = []
  private failure: Error | undefined

  constructor(
    papa: typeof Papa,
    private readonly file: CsvStreamFile,
    private readonly counter: { count: number },
  ) {
    this.nullSet = file.nullValues.length > 0 ? new Set(file.nullValues) : undefined
    this.columns = file.headers === true ? undefined : file.headers
    this.hasProtoColumn = this.columns?.includes('__proto__') ?? false
    this.headerSkipped = file.headers === true || !file.skipHeader
    // oxlint-disable-next-line etlo/no-double-cast -- papaparse accepts Node Readable streams at runtime but types only browser File
    papa.parse<string[]>(this.source as unknown as File, {
      delimiter: file.delimiter,
      skipEmptyLines: false,
      step: (result, p) => this.onStep(result, p),
      error: (err) => {
        this.failure ??= err
      },
    })
  }

  push(text: string): Record<string, unknown>[] {
    if (text.length === 0) return []
    if (!this.started) this.pushPrefix(text, false)
    else this.feedPapa(text)
    return this.drain()
  }

  end(): Record<string, unknown>[] {
    if (!this.started) this.pushPrefix('', true)
    if (this.started) {
      if (this.pendingCr) this.feedPapa('', true)
      this.currentSlice = ''
      this.currentSliceStart = this.totalCharsFed
      this.source.end()
    }
    return this.drain()
  }

  abort() {
    this.parser?.abort()
  }

  private drain(): Record<string, unknown>[] {
    if (this.failure) throw this.failure
    if (this.pending.length === 0) return []
    const ready = this.pending
    this.pending = []
    return ready
  }

  private pushPrefix(text: string, eof: boolean) {
    this.prefix += text
    while (this.skippedRows < this.file.skipRows) {
      const next = nextLineEnd(this.prefix, eof)
      if (next === -1) {
        this.refuseLongBytes(Buffer.byteLength(this.prefix, 'utf8'), this.skippedRows + 1)
        if (eof) this.prefix = ''
        return
      }
      this.refuseLongBytes(
        Buffer.byteLength(this.prefix.slice(0, next.contentEnd), 'utf8'),
        this.skippedRows + 1,
      )
      this.prefix = this.prefix.slice(next.afterEnd)
      this.skippedRows++
      this.rowNumber++
    }
    if (this.prefix.length === 0) return
    if (!eof && nextLineEnd(this.prefix, false) === -1) {
      this.refuseLongBytes(Buffer.byteLength(this.prefix, 'utf8'), this.rowNumber + 1)
      return
    }
    this.started = true
    const first = this.prefix
    this.prefix = ''
    this.feedPapa(first, eof)
  }

  private feedPapa(text: string, eof = false) {
    let slice = this.pendingCr ? `\r${text}` : text
    this.pendingCr = false
    if (!eof && slice.endsWith('\r')) {
      this.pendingCr = true
      slice = slice.slice(0, -1)
    }
    if (slice.length === 0) return
    this.currentSlice = slice
    this.currentSliceStart = this.totalCharsFed
    this.totalCharsFed += slice.length
    this.source.push(slice)
    if (this.failure) return
    const tailStart = Math.max(0, this.lastCursor - this.currentSliceStart)
    const tail = slice.slice(tailStart)
    if (tail.length > 0) {
      this.heldBytes += Buffer.byteLength(tail, 'utf8')
      if (!this.heldHasContent && tail !== '\r') this.heldHasContent = true
      this.refuseLongBytes(this.heldBytes, this.rowNumber + 1)
    }
  }

  private onStep(result: Papa.ParseStepResult<string[]>, parser: Papa.Parser) {
    this.parser = parser
    if (this.failure) return
    const endChar = result.meta.cursor
    const partStart = Math.max(0, this.lastCursor - this.currentSliceStart)
    const partEnd = Math.max(partStart, endChar - this.currentSliceStart)
    const strippedEnd = strippedLineEnd(this.currentSlice, partStart, partEnd)
    const strippedLen = strippedEnd - partStart
    const heldBytes = this.heldBytes
    const hasContent = this.heldHasContent || strippedLen > 0
    this.heldBytes = 0
    this.heldHasContent = false
    this.lastCursor = endChar

    const row = result.data
    const error = result.errors.find((entry) => entry.type !== 'Delimiter')
    if (error) {
      this.fail(
        parser,
        `row ${(this.rowNumber + 1).toLocaleString('en')} of the file is malformed CSV: ${error.message}`,
      )
      return
    }
    if (row.length === 1 && row[0] === '' && !hasContent) {
      if (partEnd > partStart) this.rowNumber++
      return
    }

    this.rowNumber++
    if (
      heldBytes + strippedLen * 3 > MAX_ROW_BYTES &&
      heldBytes + Buffer.byteLength(this.currentSlice.slice(partStart, strippedEnd), 'utf8') > MAX_ROW_BYTES
    ) {
      this.fail(parser, longRowMessage(this.rowNumber))
      return
    }
    this.acceptRow(row, parser)
  }

  private acceptRow(row: string[], parser: Papa.Parser) {
    if (!this.columns) {
      this.columns = row
      this.hasProtoColumn = row.includes('__proto__')
      return
    }
    if (!this.headerSkipped) {
      this.headerSkipped = true
      return
    }
    const columns = this.columns
    if (row.length !== columns.length) {
      const given = `${row.length} field${row.length === 1 ? '' : 's'}`
      this.fail(
        parser,
        `row ${this.rowNumber.toLocaleString('en')} of the file has ${given}, expected ${columns.length}`,
      )
      return
    }
    const record = buildCsvRecord(columns, row, this.nullSet, this.hasProtoColumn)
    this.counter.count++
    this.pending.push(record)
  }

  private refuseLongBytes(bytes: number, row: number) {
    if (bytes <= MAX_ROW_BYTES) return
    this.parser?.abort()
    throw new FileFormatError(longRowMessage(row))
  }

  private fail(parser: Papa.Parser, message: string) {
    this.failure = new FileFormatError(message)
    parser.abort()
  }
}

function longRowMessage(row: number) {
  return `row ${row.toLocaleString('en')} of the file is longer than ${MAX_FILE_LINE_MB} MB, the most a row may hold`
}

function strippedLineEnd(text: string, start: number, end: number) {
  let stop = end
  if (stop > start && text.charCodeAt(stop - 1) === 0x0a) stop--
  if (stop > start && text.charCodeAt(stop - 1) === 0x0d) stop--
  return stop
}

function buildCsvRecord(
  columns: readonly string[],
  row: readonly string[],
  nullSet: Set<string> | undefined,
  hasProtoColumn: boolean,
): Record<string, unknown> {
  const record: Record<string, unknown> = {}
  for (let i = 0; i < columns.length; i++) {
    const column = columns[i]
    if (column === undefined) continue
    const raw = row[i] ?? ''
    const value = nullSet?.has(raw) ? null : raw
    if (hasProtoColumn && column === '__proto__') {
      Object.defineProperty(record, column, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      })
    } else {
      record[column] = value
    }
  }
  return record
}

function nextLineEnd(text: string, eof: boolean): { contentEnd: number; afterEnd: number } | -1 {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i)
    if (code === 0x0a) return { contentEnd: i, afterEnd: i + 1 }
    if (code !== 0x0d) continue
    if (i + 1 < text.length) {
      return text.charCodeAt(i + 1) === 0x0a
        ? { contentEnd: i, afterEnd: i + 2 }
        : { contentEnd: i, afterEnd: i + 1 }
    }
    if (eof) return { contentEnd: i, afterEnd: i + 1 }
    return -1
  }
  return -1
}

export async function* csvRecordBatches(
  stream: ReadableStream<Bytes>,
  file: CsvStreamFile,
  counter: { count: number },
  signal: AbortSignal,
): AsyncGenerator<Record<string, unknown>[]> {
  const { default: Papa } = await import('papaparse')
  const parser = new CsvParser(Papa, file, counter)
  const decoder = new TextDecoder('utf-8')
  const reader = stream.getReader()
  try {
    for (;;) {
      signal.throwIfAborted()
      const chunk = await reader.read()
      if (chunk.done) break
      const bytes = chunk.value
      for (let at = 0; at < bytes.length; at += SLICE_BYTES) {
        signal.throwIfAborted()
        const slice = bytes.subarray(at, Math.min(at + SLICE_BYTES, bytes.length))
        const text = decoder.decode(slice, { stream: true })
        const ready = parser.push(text)
        if (ready.length > 0) yield ready
      }
    }
    signal.throwIfAborted()
    const tail = decoder.decode()
    if (tail.length > 0) {
      const ready = parser.push(tail)
      if (ready.length > 0) yield ready
    }
    const final = parser.end()
    if (final.length > 0) yield final
  } finally {
    parser.abort()
    await reader.cancel().catch(() => {})
  }
}
