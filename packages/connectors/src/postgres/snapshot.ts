import type { CopyRow } from './copy-text.ts'

interface KeyColumn {
  name: string
  position: number
}

export interface KeyedRead {
  columns: readonly string[]
  from: string
  key: readonly KeyColumn[]
}

export interface SnapshotCheckpoint {
  read: 'snapshot'
  key: readonly string[]
  after: readonly string[]
  chunks: number
}

export interface Chunk {
  number: number
  rows: number
  statement: string
}

export interface ChunkRead {
  rows: number
  last: CopyRow | null
}

const FIRST_CHUNK_ROWS = 1_000

const MOST_CHUNK_ROWS = 100_000

const rowsInChunk = (number: number) => Math.min(FIRST_CHUNK_ROWS * 2 ** (number - 1), MOST_CHUNK_ROWS)

const quotedIdentifier = (name: string) => `"${name.replaceAll('"', '""')}"`

export function quotedLiteral(value: string) {
  const quoted = `'${value.replaceAll("'", "''").replaceAll('\\', '\\\\')}'`
  return value.includes('\\') ? `E${quoted}` : quoted
}

const keyNames = (read: KeyedRead) => read.key.map(({ name }) => name)

export function chunkOf(read: KeyedRead, checkpoint: SnapshotCheckpoint | null): Chunk {
  const number = (checkpoint?.chunks ?? 0) + 1
  const rows = rowsInChunk(number)
  const keys = qualifiedKey(read)
  const past = checkpoint ? ` where (${keys}) > (${checkpoint.after.map(quotedLiteral).join(', ')})` : ''
  const select = `select ${read.columns.join(', ')} from ${read.from}`
  return { number, rows, statement: `${select}${past} order by ${keyOrder(read)} limit ${rows}` }
}

const keyOrder = (read: KeyedRead) =>
  keyNames(read)
    .map((name) => `${read.from}.${quotedIdentifier(name)} using <`)
    .join(', ')

const qualifiedKey = (read: KeyedRead) =>
  keyNames(read)
    .map((name) => `${read.from}.${quotedIdentifier(name)}`)
    .join(', ')

export function rowsByKey(read: KeyedRead, keys: readonly (readonly string[])[]) {
  const listed = keys.map((key) => `(${key.map(quotedLiteral).join(', ')})`).join(', ')
  return `select ${read.columns.join(', ')} from ${read.from} where (${qualifiedKey(read)}) in (${listed})`
}

export const keyOfRow = (read: KeyedRead, row: CopyRow) =>
  read.key.map(({ position }) => row[position] ?? null)

export function checkpointAfter(
  read: KeyedRead,
  chunk: Chunk,
  { rows, last }: ChunkRead,
): SnapshotCheckpoint | 'finished' {
  if (rows < chunk.rows || !last) return 'finished'
  const after = read.key.map(({ name, position }) => {
    const value = last[position]
    if (value === null || value === undefined) {
      throw new Error(
        `Postgres returned a row whose primary key column ${name} is NULL, so the read can't go on`,
      )
    }
    return value
  })
  return { read: 'snapshot', key: keyNames(read), after, chunks: chunk.number }
}

export function chunksInAll(estimatedRows: number, readingChunk: number) {
  let chunks = 1
  for (let covered = rowsInChunk(1); covered < estimatedRows; covered += rowsInChunk(chunks)) chunks++
  return Math.max(chunks, readingChunk)
}

const isTextList = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

export function resumedAt(read: KeyedRead, state: unknown): SnapshotCheckpoint | null {
  if (typeof state !== 'object' || state === null) return null
  const saved = state as Partial<Record<keyof SnapshotCheckpoint, unknown>>
  const key = keyNames(read)
  if (saved.read !== 'snapshot' || !isTextList(saved.key) || !isTextList(saved.after)) return null
  if (saved.key.join('\0') !== key.join('\0') || saved.after.length !== key.length) return null
  if (typeof saved.chunks !== 'number' || !Number.isInteger(saved.chunks) || saved.chunks < 1) return null
  return { read: 'snapshot', key, after: saved.after, chunks: saved.chunks }
}
