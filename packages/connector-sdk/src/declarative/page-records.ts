import type { ColumnType, DecimalType, Partition, PartitionValue } from '../connector.ts'
import { isDecimalType } from '../decimals.ts'
import { decimalNumber, INTEGER_TEXT, roundHalfAway } from '../numbers.ts'
import { timestampText } from '../timestamps.ts'
import { Template } from './expressions.ts'
import { readFirst, readPath } from './paths.ts'
import type { Columnar, StreamSpec } from './spec.ts'

export function pageItems(label: string, stream: StreamSpec, body: unknown): unknown[] {
  const found = readPath(body, stream.records)
  if (!stream.single) {
    if (Array.isArray(found)) return found
    throw new Error(
      `${label}: records path "${stream.records}" did not point to an array. ` +
        'If the endpoint returns one record, set single: true; otherwise point records at the list.',
    )
  }
  if (found !== null && typeof found === 'object' && !Array.isArray(found)) return [found]
  throw new Error(
    `${label}: records path "${stream.records}" did not point to an object, which single: true reads as one record. ` +
      'If the endpoint returns a list, remove single.',
  )
}

export function columnarRecords(label: string, columnar: Columnar, body: unknown, rows: unknown[]) {
  const inFirstRow = columnar.names === undefined
  if (inFirstRow && rows.length === 0) return []
  const header = inFirstRow
    ? rowCells(label, columnar, rows[0], 0)
    : joinedLists(label, body, 'names', columnar.names ?? [], 'the response')
  const columns = columnNames(label, header)
  const first = inFirstRow ? 1 : 0
  return rows.slice(first).map((row, i) => {
    const at = first + i
    const values = rowCells(label, columnar, row, at)
    if (values.length !== columns.length) {
      const given = `${values.length} value${values.length === 1 ? '' : 's'}`
      throw new Error(
        `${label}: row ${at + 1} has ${given} for ${columns.length} columns; check that names and cells read the ` +
          'same columns, or read rows the API shortens (e.g. by leaving out empty cells) with a records expression',
      )
    }
    return Object.fromEntries(columns.map((column, index) => [column, values[index]]))
  })
}

function rowCells(label: string, columnar: Columnar, row: unknown, at: number) {
  const cells = joinedLists(label, row, 'cells', columnar.cells, `row ${at + 1}`)
  return cells.map((cell) => readPath(cell, columnar.value))
}

const LIST_FIXES = {
  names: 'point names at the list of column names, or leave it out when the first row holds them',
  cells: 'point cells at the list of values in each row, or leave it out when the row is the list',
}

function joinedLists(
  label: string,
  value: unknown,
  field: keyof typeof LIST_FIXES,
  paths: string | string[],
  where: string,
): unknown[] {
  const list = typeof paths === 'string' ? [paths] : paths
  return list.flatMap((path) => {
    const found = readPath(value, path)
    if (Array.isArray(found)) return found
    const read = path === '' ? where : `${field} path "${path}" in ${where}`
    throw new Error(`${label}: ${read} is not a list; ${LIST_FIXES[field]}`)
  })
}

function columnNames(label: string, names: unknown[]): string[] {
  const seen = new Map<string, number>()
  return names.map((name, at) => {
    if (typeof name !== 'string' || name === '') {
      throw new Error(
        `${label}: column ${at + 1}'s name is not text; point names at the names themselves, e.g. ` +
          'headers[*].name rather than headers',
      )
    }
    const first = seen.get(name)
    if (first !== undefined) {
      throw new Error(
        `${label}: columns ${first + 1} and ${at + 1} have the same name; a table needs distinct column names, so ` +
          'name the columns in a records expression',
      )
    }
    seen.set(name, at)
    return name
  })
}

export const topField = (path: string) => path.split(/[.[]/)[0] ?? path

export function fieldPathList(fields: StreamSpec['fields'], column: string) {
  const mapping = Object.hasOwn(fields, column) ? fields[column] : undefined
  if (mapping === undefined) return [column]
  return typeof mapping === 'string' ? [mapping] : mapping
}

export function coerce(value: unknown, type: ColumnType): unknown {
  if (value === null || value === undefined || value === '') return null
  if (isDecimalType(type)) return value
  switch (type) {
    case 'UUID':
    case 'BLOB':
    case 'TIME':
      return value
    case 'BIGINT':
    case 'DOUBLE': {
      const number = decimalNumber(value)
      if (number === undefined || !Number.isFinite(number)) return undefined
      // JS: a number past 2^53 can't tell neighbouring integers apart.
      if (typeof value === 'string' && INTEGER_TEXT.test(value) && !Number.isSafeInteger(number)) {
        return value.trim()
      }
      return type === 'BIGINT' ? roundHalfAway(number) : number
    }
    case 'BOOLEAN':
      if (typeof value === 'boolean') return value
      if (value === 'true' || value === 1 || value === '1') return true
      if (value === 'false' || value === 0 || value === '0') return false
      return undefined
    case 'TIMESTAMP':
    case 'DATE': {
      const text = timestampText(value)
      if (text === undefined) return undefined
      return type === 'DATE' ? text.slice(0, 10) : text
    }
    case 'JSON':
      return value
    case 'VARCHAR':
      return typeof value === 'object' ? JSON.stringify(value) : String(value)
  }
}

const COERCE_FAILURES: Record<Exclude<ColumnType, DecimalType>, string> = {
  UUID: 'not a UUID',
  BLOB: 'not bytes',
  TIME: 'not a time',
  BIGINT: 'not a number',
  DOUBLE: 'not a number',
  BOOLEAN: 'not a boolean',
  TIMESTAMP: 'not a timestamp',
  DATE: 'not a date',
  VARCHAR: 'not text',
  JSON: 'not JSON',
}

export const coerceFailure = (type: ColumnType) =>
  `${type}: ${isDecimalType(type) ? 'not a number' : COERCE_FAILURES[type]}`

export const isPartitionValue = (value: unknown): value is PartitionValue =>
  (typeof value === 'string' && value !== '') || typeof value === 'number' || typeof value === 'boolean'

export function columnSource(
  stream: StreamSpec,
  column: string,
  raw: unknown,
  partition: Partition,
  computed: Record<string, unknown>,
) {
  if (Object.hasOwn(partition, column)) return partition[column]
  if (Object.hasOwn(computed, column)) return computed[column]
  return readFirst(raw, fieldPathList(stream.fields, column))
}

export function recordFieldsRead(stream: StreamSpec) {
  const texts = [...Object.values(stream.computed), ...(stream.filter === undefined ? [] : [stream.filter])]
  const fields: string[] = []
  for (const text of texts) {
    const template = Template.parse(text)
    if ('error' in template) continue
    for (const { scope, key } of template.references()) {
      if (scope === 'record' && key !== undefined) fields.push(key)
    }
  }
  return fields
}

export function pageFieldsRead(stream: StreamSpec) {
  const pagination = stream.pagination
  if (pagination.type !== 'cursor' || pagination.token === undefined) return []
  const template = Template.parse(pagination.token)
  if ('error' in template) return []
  return template
    .references()
    .flatMap(({ scope, key }) => (scope === 'lastRecord' && key !== undefined ? [key] : []))
}
