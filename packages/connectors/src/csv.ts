import type Papa from 'papaparse'
import { createReadStream } from 'node:fs'
import { basename, extname } from 'node:path'
import {
  buildColumnBatchFromStrings,
  defineConnector,
  type ColumnType,
  type ConnectorContext,
  type StreamSchema,
  type TextColumnSpec,
} from '@etlo/connector-sdk'

const BATCH_SIZE = 5_000
const INFERENCE_ROWS = 2_000
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/
const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/

function filePath(ctx: ConnectorContext) {
  const path = String(ctx.config.path ?? '')
  if (!path) throw new Error('No CSV path configured')
  return path
}

async function* csvChunks(path: string, size: number): AsyncGenerator<string[][]> {
  const { default: Papa } = await import('papaparse')
  const file = createReadStream(path, { encoding: 'utf8' })
  let rows: string[][] = []
  let parser: Papa.Parser | undefined
  let done = false
  let failure: Error | undefined
  let rowNumber = 0
  let wake: (() => void) | undefined
  const notify = () => {
    wake?.()
    wake = undefined
  }

  file.on('error', (error) => {
    failure = error
    notify()
  })
  // oxlint-disable-next-line etlo/no-double-cast -- papaparse accepts Node ReadStream at runtime but types only browser File
  Papa.parse<string[]>(file as unknown as File, {
    skipEmptyLines: true,
    step(result, p) {
      parser = p
      rowNumber++
      // Papa Parse: a 'Delimiter' error says it couldn't detect the delimiter and defaulted to a comma, as in any one-column file.
      const error = result.errors.find((e) => e.type !== 'Delimiter')
      if (error) {
        failure = new Error(`CSV parse error on row ${rowNumber}: ${error.message}`)
        p.abort()
        notify()
        return
      }
      rows.push(result.data)
      if (rows.length >= size) {
        p.pause()
        notify()
      }
    },
    complete() {
      done = true
      notify()
    },
    error(error) {
      failure = error
      notify()
    },
  })

  try {
    for (;;) {
      if (failure) throw failure
      if (rows.length >= size || (done && rows.length > 0)) {
        const chunk = rows
        rows = []
        yield chunk
        if (!done) parser?.resume()
        continue
      }
      if (done) return
      await new Promise<void>((resolve) => (wake = resolve))
    }
  } finally {
    if (!done) parser?.abort()
    file.destroy()
  }
}

function columnName(header: string) {
  const name = header
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_|_$/g, '')
  return /^[a-z_]/.test(name) ? name || 'column' : `c_${name}`
}

function columnNames(header: string[]) {
  const seen = new Set<string>()
  return header.map((field) => {
    const base = columnName(field)
    let name = base
    for (let n = 2; seen.has(name); n++) name = `${base}_${n}`
    seen.add(name)
    return name
  })
}

async function head(path: string, limit = INFERENCE_ROWS + 1) {
  for await (const chunk of csvChunks(path, limit)) {
    const [header, ...rows] = chunk
    if (header) return { header, rows }
  }
  throw new Error(`${path} is empty`)
}

const BIGINT_CELL = /^-?\d{1,15}$/
const BOOL_CELL = /^(true|false)$/i

const TYPE_FLAGS = {
  BIGINT: 1,
  DOUBLE: 2,
  BOOLEAN: 4,
  DATE: 8,
  TIMESTAMP: 16,
} as const

const ALL_TYPE_FLAGS =
  TYPE_FLAGS.BIGINT | TYPE_FLAGS.DOUBLE | TYPE_FLAGS.BOOLEAN | TYPE_FLAGS.DATE | TYPE_FLAGS.TIMESTAMP

const TYPE_CHECKS: readonly [number, ColumnType, (v: string) => boolean][] = [
  [TYPE_FLAGS.BIGINT, 'BIGINT', (v) => BIGINT_CELL.test(v)],
  [TYPE_FLAGS.DOUBLE, 'DOUBLE', (v) => v.trim() !== '' && Number.isFinite(Number(v))],
  [TYPE_FLAGS.BOOLEAN, 'BOOLEAN', (v) => BOOL_CELL.test(v)],
  [TYPE_FLAGS.DATE, 'DATE', (v) => ISO_DATE.test(v)],
  [TYPE_FLAGS.TIMESTAMP, 'TIMESTAMP', (v) => ISO_TIMESTAMP.test(v) && !Number.isNaN(Date.parse(v))],
]

function cellTypeMask(v: string, mask: number): number {
  let next = mask
  for (const [flag, , matches] of TYPE_CHECKS) {
    if ((next & flag) !== 0 && !matches(v)) next &= ~flag
  }
  return next
}

function columnTypeFromMask(mask: number): ColumnType {
  for (const [flag, type] of TYPE_CHECKS) {
    if ((mask & flag) !== 0) return type
  }
  return 'VARCHAR'
}

function inferColumnType(rows: string[][], col: number): ColumnType {
  let hasValue = false
  let mask = ALL_TYPE_FLAGS
  for (const row of rows) {
    const v = row[col] ?? ''
    if (v === '') continue
    hasValue = true
    mask = cellTypeMask(v, mask)
    if (mask === 0) return 'VARCHAR'
  }
  return hasValue ? columnTypeFromMask(mask) : 'VARCHAR'
}

function schemaFor(ctx: ConnectorContext, path: string, header: string[], rows: string[][]): StreamSchema {
  const columns: Record<string, ColumnType> = {}
  columnNames(header).forEach((name, i) => {
    columns[name] = inferColumnType(rows, i)
  })
  const streamName = String(ctx.config.stream || '') || columnName(basename(path, extname(path)))
  const primaryKey = String(ctx.config.primaryKey ?? '').trim()
  return {
    name: streamName,
    primaryKey: primaryKey ? [columnName(primaryKey)] : [],
    columns,
    syncMode: 'snapshot',
  }
}

const GREEN = '#257F5B'

const CSV_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<rect width="100" height="100" fill="${GREEN}"/>
<g fill="#fff" transform="translate(50 50) scale(0.82) translate(-50 -50)">
<path d="M22 26C22 20.5 26.5 16 32 16H53C56 16 58.8 17.2 61 19.3L74.7 33C76.8 35.2 78 38 78 41V74C78 79.5 73.5 84 68 84H32C26.5 84 22 79.5 22 74Z"/>
<path d="M54 16.5V30C54 34.4 57.6 38 62 38H77.5" fill="none" stroke="${GREEN}" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round"/>
<rect x="31" y="50" width="16" height="9" rx="3.5" fill="${GREEN}"/>
<rect x="53" y="50" width="16" height="9" rx="3.5" fill="${GREEN}"/>
<rect x="31" y="65" width="16" height="9" rx="3.5" fill="${GREEN}"/>
<rect x="53" y="65" width="16" height="9" rx="3.5" fill="${GREEN}"/>
</g>
</svg>`

export default defineConnector({
  id: 'csv',
  name: 'CSV file',
  version: '0.2.0',
  description: 'A CSV file on this Mac',
  hosts: [],
  icon: CSV_ICON,
  configFields: [
    {
      key: 'path',
      label: 'File path',
      type: 'path',
      required: true,
      placeholder: '/Users/me/data/orders.csv',
    },
    { key: 'stream', label: 'Table name', type: 'string', description: 'Defaults to the file name.' },
    { key: 'primaryKey', label: 'Primary key column', type: 'string' },
  ],

  async check(ctx) {
    await head(filePath(ctx), 1)
  },

  async discover(ctx) {
    const path = filePath(ctx)
    const { header, rows } = await head(path)
    return [schemaFor(ctx, path, header, rows)]
  },

  async *read(ctx, { stream }) {
    let mapping: TextColumnSpec[] | undefined
    let line = 0
    for await (const chunk of csvChunks(filePath(ctx), BATCH_SIZE)) {
      ctx.signal.throwIfAborted()
      let rows = chunk
      if (!mapping) {
        const [header, ...rest] = chunk
        if (!header) continue
        const names = columnNames(header)
        const discovered = (column: string) =>
          (Object.hasOwn(stream.columns, column) ? stream.columns[column] : undefined) ?? 'VARCHAR'
        mapping = names.map((name, sourceIndex) => ({ name, type: discovered(name), sourceIndex }))
        rows = rest
        line = 1
      }
      for (const row of rows) {
        line++
        if (row.length !== mapping.length) {
          throw new Error(`CSV row ${line} has ${row.length} fields, but the header has ${mapping.length}`)
        }
      }
      if (rows.length > 0) {
        yield {
          type: 'columns',
          batch: buildColumnBatchFromStrings(mapping, rows, {
            emptyStringIsNull: true,
            exactDoubleIntegers: false,
          }),
        }
      }
    }
  },
})
