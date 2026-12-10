import { RepairNeeded, type ResponseShape, type StreamExpectations } from '../connector.ts'
import { hasPath, readPath } from './paths.ts'
import { recordsRead, type StreamSpec } from './spec.ts'

export function requireValues(stream: StreamSpec, records: Record<string, unknown>[]) {
  const required = stream.required ?? []
  for (const [index, record] of records.entries()) {
    const missing = (column: string) => record[column] === null || record[column] === undefined
    const key = stream.primaryKey.find(missing)
    if (key !== undefined) {
      throw new RepairNeeded(
        stream.name,
        `record ${index + 1} of a page has no value for its primary key ${key}`,
      )
    }
    const column = required.find(missing)
    if (column !== undefined) {
      throw new RepairNeeded(
        stream.name,
        `record ${index + 1} of a page has no value for ${column}, a column the stream marks required`,
      )
    }
  }
}

interface FinishedRead {
  expected: StreamExpectations | undefined
  records: number
  full: boolean
  skipped: boolean
}

export function requireRows(stream: StreamSpec, read: FinishedRead) {
  const before = read.expected?.rows ?? 0
  if (!read.full || read.skipped || read.records > 0 || before === 0) return
  throw new RepairNeeded(
    stream.name,
    `it read no rows, where its last successful sync read ${before.toLocaleString('en')}`,
  )
}

function valueType(value: unknown) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value === 'object' ? 'object' : typeof value
}

const readsWholeRecord = (path: string) => path === ''

export function recordedShape(
  records: unknown[],
  paths: Record<string, readonly string[]>,
): ResponseShape | null {
  const fields: Record<string, string> = {}
  for (const path of new Set(Object.values(paths).flat())) {
    if (readsWholeRecord(path)) continue
    const holder = records.find((record) => hasPath(record, path))
    if (holder !== undefined) fields[path] = valueType(readPath(holder, path))
  }
  return Object.keys(fields).length > 0 ? { fields } : null
}

const described = (fields: Record<string, string>) =>
  Object.entries(fields)
    .toSorted(([a], [b]) => a.localeCompare(b))
    .map(([path, type]) => `${path} (${type})`)
    .join(', ')

function topLevel(body: unknown) {
  if (Array.isArray(body)) return 'a list'
  if (body === null || typeof body !== 'object') return valueType(body)
  const keys = Object.keys(body)
  return keys.length > 0 ? keys.join(', ') : 'nothing'
}

function shapeOf(record: unknown) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return valueType(record)
  return described(Object.fromEntries(Object.entries(record).map(([key, value]) => [key, valueType(value)])))
}

export function requireShape(
  stream: StreamSpec,
  body: unknown,
  shape: ResponseShape | undefined,
  reads: readonly string[],
) {
  if (!shape || recordsRead(stream).kind !== 'path') return
  const items = recordsIn(stream, readPath(body, stream.records))
  if (!items) {
    const at = stream.records === '' ? 'the top level' : stream.records
    throw new RepairNeeded(
      stream.name,
      `the response no longer has its records at ${at}; its top level has ${topLevel(body)}`,
    )
  }
  if (items.length === 0) return
  const readSet = new Set(reads)
  const held = Object.keys(shape.fields).filter((path) => readSet.has(path))
  const { lost, retyped } = collectShapeMismatches(items, shape, held)
  if (lost.length === 0 && retyped.length === 0) return
  throwShapeRepair(stream.name, items[0], shape, held, lost, retyped)
}

function collectShapeMismatches(items: unknown[], shape: ResponseShape, held: string[]) {
  const lost: string[] = []
  const retyped: string[] = []
  for (const path of held) {
    const check = checkPathInItems(items, path, shape.fields[path] ?? '')
    if (check?.kind === 'lost') lost.push(path)
    else if (check?.kind === 'retyped') retyped.push(check.message)
  }
  return { lost, retyped }
}

function throwShapeRepair(
  streamName: string,
  sample: unknown,
  shape: ResponseShape,
  held: string[],
  lost: string[],
  retyped: string[],
): never {
  const tested = Object.fromEntries(held.map((path) => [path, shape.fields[path] ?? '']))
  const detail =
    lost.length > 0
      ? `the response no longer has ${lost.join(', ')}`
      : `in the response, ${retyped.join('; ')}`
  throw new RepairNeeded(
    streamName,
    `${detail}, which the mapping reads. Tested: ${described(tested)}. Now: ${shapeOf(sample)}`,
  )
}

const aType = (type: string) => `${/^[aeiou]/.test(type) ? 'an' : 'a'} ${type}`

type PathCheck = { kind: 'lost' } | { kind: 'retyped'; message: string } | null

function checkPathInItems(items: unknown[], path: string, tested: string): PathCheck {
  let sawPresent = false
  let nonNullTypes: Set<string> | null = null
  for (const item of items) {
    if (!hasPath(item, path)) continue
    sawPresent = true
    const type = valueType(readPath(item, path))
    if (type === tested) return null
    if (type !== 'null') {
      nonNullTypes ??= new Set()
      nonNullTypes.add(type)
    }
  }
  if (!sawPresent) return { kind: 'lost' }
  if (nonNullTypes === null) return null
  const now = [...nonNullTypes].map(aType).join(' or ')
  return { kind: 'retyped', message: `${path} is ${now}, where it was ${aType(tested)} when tested` }
}

function recordsIn(stream: StreamSpec, found: unknown): unknown[] | null {
  if (!stream.single) return Array.isArray(found) ? found : null
  const isRecord = found !== null && typeof found === 'object' && !Array.isArray(found)
  return isRecord ? [found] : null
}
