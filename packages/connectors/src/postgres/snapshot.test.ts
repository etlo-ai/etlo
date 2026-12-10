import { describe, expect, test } from 'bun:test'
import { cursorAfter, incrementalStart, type CursorCheckpoint } from './incremental.ts'
import {
  checkpointAfter,
  chunksInAll,
  chunkOf,
  keyOfRow,
  rowsByKey,
  resumedAt,
  type KeyedRead,
  type SnapshotCheckpoint,
} from './snapshot.ts'
import type { TableCursor } from './tables.ts'

const orders: KeyedRead = {
  columns: ['"id"', '"note"'],
  from: '"public"."orders"',
  key: [{ name: 'id', position: 0 }],
}

const lines: KeyedRead = {
  columns: ['"note"', '"order"', '"line"'],
  from: '"public"."lines"',
  key: [
    { name: 'order', position: 1 },
    { name: 'line', position: 2 },
  ],
}

describe('chunks of a snapshot', () => {
  test('the first reads the smallest keys, in the order of the same operator the next one starts past them by', () => {
    expect(chunkOf(orders, null)).toEqual({
      number: 1,
      rows: 1_000,
      statement:
        'select "id", "note" from "public"."orders" order by "public"."orders"."id" using < limit 1000',
    })
  })

  test('the next starts past the last key read, in a statement of its own, and reads twice as many rows', () => {
    const first = chunkOf(lines, null)
    const after = checkpointAfter(lines, first, { rows: 1_000, last: ['x', '7', '12'] })
    expect(after).toEqual({ read: 'snapshot', key: ['order', 'line'], after: ['7', '12'], chunks: 1 })
    expect(chunkOf(lines, after === 'finished' ? null : after)).toEqual({
      number: 2,
      rows: 2_000,
      statement:
        'select "note", "order", "line" from "public"."lines" where ("public"."lines"."order", "public"."lines"."line") > (\'7\', \'12\') ' +
        'order by "public"."lines"."order" using <, "public"."lines"."line" using < limit 2000',
    })
  })

  test('grow to at most 100,000 rows', () => {
    const late: SnapshotCheckpoint = { read: 'snapshot', key: ['id'], after: ['1'], chunks: 40 }
    expect(chunkOf(orders, late).rows).toBe(100_000)
  })

  test('a key holding quotes or backslashes is quoted as a literal, whatever the server makes of backslashes', () => {
    const after: SnapshotCheckpoint = { read: 'snapshot', key: ['id'], after: ["O'Brien \\ Sons"], chunks: 1 }
    expect(chunkOf(orders, after).statement).toContain(
      `where ("public"."orders"."id") > (E'O''Brien \\\\ Sons')`,
    )
  })

  test('one that returns fewer rows than it asked for is the last', () => {
    const first = chunkOf(orders, null)
    expect(checkpointAfter(orders, first, { rows: 999, last: ['999', null] })).toBe('finished')
    expect(checkpointAfter(orders, first, { rows: 0, last: null })).toBe('finished')
  })

  test('are counted in all from the rows the table is estimated to hold, never fewer than read so far', () => {
    expect(chunksInAll(0, 1)).toBe(1)
    expect(chunksInAll(1_000, 1)).toBe(1)
    expect(chunksInAll(7_001, 1)).toBe(4)
    expect(chunksInAll(1_000_000, 1)).toBe(16)
    expect(chunksInAll(1_000, 5)).toBe(5)
  })
})

describe('a snapshot resumed', () => {
  test('carries on from a checkpoint on the same key', () => {
    const saved: SnapshotCheckpoint = { read: 'snapshot', key: ['id'], after: ['41'], chunks: 3 }
    expect(resumedAt(orders, saved)).toEqual(saved)
  })

  test('starts over from a checkpoint on another key, or one it does not recognise', () => {
    expect(resumedAt(orders, { read: 'snapshot', key: ['code'], after: ['41'], chunks: 3 })).toBeNull()
    expect(resumedAt(orders, { read: 'snapshot', key: ['id'], after: [], chunks: 3 })).toBeNull()
    expect(resumedAt(orders, { page: 2 })).toBeNull()
    expect(resumedAt(orders, undefined)).toBeNull()
  })
})

describe('rows fetched by key', () => {
  test('are read with the select list of a snapshot, for every key asked, in one statement', () => {
    expect(
      rowsByKey(lines, [
        ['7', '12'],
        ["O'Brien", '1'],
      ]),
    ).toBe(
      'select "note", "order", "line" from "public"."lines" where ("public"."lines"."order", "public"."lines"."line") ' +
        "in (('7', '12'), ('O''Brien', '1'))",
    )
  })

  test('are matched to the keys asked by the key columns of the row read', () => {
    expect(keyOfRow(lines, ['x', '7', '12'])).toEqual(['7', '12'])
  })
})

describe('incremental cursor reads', () => {
  const ordersWithCursor: KeyedRead = {
    columns: ['"id"', '"note"', '"updated_at"'],
    from: '"public"."orders"',
    key: [{ name: 'id', position: 0 }],
  }
  const updatedAt: TableCursor = { source: 'updated_at', type: 'timestamptz', position: 2 }
  const readTo = (cursor: string | null): CursorCheckpoint => ({
    read: 'cursor',
    cursorField: 'updated_at',
    type: 'timestamptz',
    cursor,
  })
  const halfwayThrough: SnapshotCheckpoint = { read: 'snapshot', key: ['id'], after: ['1000'], chunks: 1 }

  test('a cursor checkpoint of its column resumes from that cursor', () => {
    const saved = readTo('2026-01-02 00:00:00+00')
    expect(incrementalStart(updatedAt, ordersWithCursor, saved)).toEqual({
      from: 'cursor',
      checkpoint: saved,
    })
  })

  test('a first snapshot stopped halfway resumes at its chunk, keeping the cursor it started from', () => {
    const saved = { ...halfwayThrough, since: readTo('2026-01-02 00:00:00+00') }
    expect(incrementalStart(updatedAt, ordersWithCursor, saved)).toEqual({
      from: 'first snapshot',
      checkpoint: saved,
    })
  })

  test('nothing saved, a cursor of another column or type, or a snapshot that kept no cursor reads from nothing', () => {
    const elsewhere = [
      undefined,
      null,
      { ...readTo('2026-01-02 00:00:00+00'), cursorField: 'created_at' },
      { ...readTo('41'), type: 'int8' },
      halfwayThrough,
      { ...halfwayThrough, since: { ...readTo('2026-01-02 00:00:00+00'), cursorField: 'created_at' } },
      { read: 'cursor', cursorField: 'updated_at', type: 'timestamptz', cursor: 7 },
    ]
    for (const state of elsewhere) {
      expect(incrementalStart(updatedAt, ordersWithCursor, state)).toEqual({ from: 'nothing' })
    }
  })

  test('the checkpoint after a batch holds the cursor of the last row read', () => {
    const last = ['3', 'paid', '2026-03-01 10:00:00.5+00']
    expect(cursorAfter(updatedAt, readTo('2026-01-02 00:00:00+00'), last)).toEqual(
      readTo('2026-03-01 10:00:00.5+00'),
    )
  })
})
