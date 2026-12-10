import { expect, test } from 'bun:test'
import { PartitionCursor, type CursorValue, type PartitionCursorOptions } from './partition-cursor.ts'
import type { StreamSpec } from './spec.ts'

type Incremental = NonNullable<StreamSpec['incremental']>

const day = (n: number, hours = 0) => new Date(Date.UTC(2026, 0, n, hours)).toISOString()
const ms = (text: string) => Date.parse(text)

const pr = (id: number, updatedAt: string | null) => ({ id, updated_at: updatedAt })

function incremental(settings: Partial<Incremental> = {}): Incremental {
  return {
    cursorField: 'updated_at',
    in: 'query',
    format: 'iso',
    lookbackSeconds: 0,
    missingCursor: 'keep',
    ...settings,
  }
}

function cursorOf(
  options: Partial<PartitionCursorOptions> & { incremental: Incremental },
  logs: string[] = [],
) {
  return new PartitionCursor({
    label: 'streams.pulls',
    primaryKey: ['id'],
    partition: {},
    saved: {},
    nowMs: ms(day(10)),
    startMs: () => undefined,
    log: (message) => logs.push(message),
    secrets: {},
    ...options,
  })
}

function readPages(cursor: PartitionCursor, pages: Record<string, unknown>[][]) {
  const kept: unknown[][] = []
  const checkpoints: CursorValue[] = []
  for (const records of pages) {
    const verdict = cursor.page(records)
    kept.push(verdict.keep.map((record) => record.id))
    if (verdict.checkpoint !== undefined) checkpoints.push(verdict.checkpoint.cursor ?? 'cleared')
    if (verdict.stop) break
  }
  return { kept, checkpoints, end: cursor.endRead()?.cursor }
}

test('integer cursors past 2^53, which arrive as text, are ordered as numbers', () => {
  const cursor = cursorOf({ incremental: incremental() })
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [[pr(1, '9007199254740993'), pr(2, '10000000000000000001')]])
    expect(result.end).toBe('10000000000000000001')
  }
})

test('a newest-first read keeps records from the cursor on, and stops after the first page that reaches older ones', () => {
  const cursor = cursorOf({ incremental: incremental({ order: 'desc' }), saved: { cursor: day(5) } })
  const [read, ...others] = [...cursor.reads()]
  expect(read).toEqual({ startMs: ms(day(5)) })
  expect(others).toEqual([])

  const result = readPages(cursor, [
    [pr(9, day(7)), pr(8, day(6))],
    [pr(7, day(5)), pr(6, day(4))],
    [pr(5, day(3))],
  ])
  expect(result).toEqual({ kept: [[9, 8], [7]], checkpoints: [], end: day(7) })
})

test('a newest-first read that finds a record out of order says by how much, and reads on to the end', () => {
  const logs: string[] = []
  const cursor = cursorOf({ incremental: incremental({ order: 'desc' }), saved: { cursor: day(5) } }, logs)
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [
      [pr(9, day(7)), pr(8, day(6))],
      [pr(7, day(8)), pr(6, day(4))],
      [pr(5, day(5)), pr(4, day(3))],
    ])
    expect(result).toEqual({ kept: [[9, 8], [7], [5]], checkpoints: [], end: day(8) })
  }
  expect(logs).toEqual([
    "streams.pulls: records aren't in descending updated_at order: #7 (updated_at 2026-01-08T00:00:00.000Z) is 2 days " +
      'newer than the oldest record before it, so it reads every page instead of stopping at the cursor. Stopping ' +
      'early again would take incremental.lookbackSeconds above 172800, at which point every sync reads every page ' +
      'anyway, so leave order and lookbackSeconds as they are.',
  ])
})

test('a newest-first record newer than the oldest by no more than the lookback is still in order', () => {
  const logs: string[] = []
  const settings = incremental({ order: 'desc', lookbackSeconds: 7200 })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(5) } }, logs)
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [
      [pr(9, day(7)), pr(8, day(6)), pr(7, day(6, 2))],
      [pr(6, day(4, 23)), pr(5, day(4, 21))],
      [pr(4, day(3))],
    ])
    expect(result).toEqual({ kept: [[9, 8, 7], [6]], checkpoints: [], end: day(7) })
  }
  expect(logs).toEqual([])
})

test('a misorder note names the record without the partition values its label shows', () => {
  const logs: string[] = []
  const cursor = cursorOf(
    {
      label: 'streams.pulls (repo web)',
      incremental: incremental({ order: 'desc' }),
      primaryKey: ['repo', 'id'],
      partition: { repo: 'web' },
      saved: { cursor: day(5) },
    },
    logs,
  )
  for (const _ of cursor.reads()) {
    readPages(cursor, [
      [
        { repo: 'web', ...pr(9, day(6)) },
        { repo: 'web', ...pr(8, day(6, 3)) },
      ],
    ])
  }
  expect(logs[0]).toStartWith(
    "streams.pulls (repo web): records aren't in descending updated_at order: #8 (updated_at 2026-01-06T03:00:00.000Z) " +
      'is 3 h newer than the oldest record before it, so it reads every page instead of stopping at the cursor. If ' +
      "the API's order is only ever off by about that much, set incremental.lookbackSeconds above it (e.g. 10800)",
  )
})

test('a read without a filter keeps records from the cursor less the lookback', () => {
  const settings = incremental({ lookbackSeconds: 3600 })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(5) } })
  for (const read of cursor.reads()) {
    expect(read).toEqual({ startMs: ms(day(5)) - 3_600_000 })
    const result = readPages(cursor, [
      [pr(1, day(4, 22)), pr(2, day(4, 23)), pr(3, day(5)), pr(4, null)],
      [pr(5, day(6)), pr(6, day(3))],
    ])
    expect(result).toEqual({ kept: [[2, 3, 4], [5]], checkpoints: [], end: day(6) })
  }
})

test('an ascending read checkpoints below the last cursor seen, until a record breaks the order and takes them back', () => {
  const logs: string[] = []
  const cursor = cursorOf({ incremental: incremental({ param: 'since', order: 'asc' }) }, logs)
  for (const read of cursor.reads()) {
    expect(read).toEqual({})
    const result = readPages(cursor, [
      [pr(1, day(1)), pr(2, day(2))],
      [pr(3, day(2)), pr(4, day(3))],
      [pr(5, day(3))],
      [pr(6, day(1)), pr(7, day(4))],
      [pr(8, day(5))],
    ])
    expect(result).toEqual({
      kept: [[1, 2], [3, 4], [5], [6, 7], [8]],
      checkpoints: [day(1), day(2), 'cleared'],
      end: day(5),
    })
  }
  expect(logs).toEqual([
    "streams.pulls: records aren't in ascending updated_at order: #6 (updated_at 2026-01-01T00:00:00.000Z) is 2 days " +
      'older than the newest record before it, so it checkpoints only at the end of the read. Checkpointing as it ' +
      'reads again would take incremental.lookbackSeconds above 172800, at which point every sync re-reads more ' +
      'than a day of records, so leave order and lookbackSeconds as they are.',
  ])
})

test('an ascending record older than the newest by no more than the lookback keeps the read checkpointing', () => {
  const logs: string[] = []
  const settings = incremental({ param: 'since', order: 'asc', lookbackSeconds: 7200 })
  const cursor = cursorOf({ incremental: settings }, logs)
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [
      [pr(1, day(1, 0)), pr(2, day(1, 3)), pr(3, day(1, 2))],
      [pr(4, day(1, 6)), pr(5, day(1, 5))],
      [pr(6, day(1, 5)), pr(7, day(1, 8))],
    ])
    expect(result).toEqual({
      kept: [
        [1, 2, 3],
        [4, 5],
        [6, 7],
      ],
      checkpoints: [day(1, 0), day(1, 3), day(1, 5)],
      end: day(1, 8),
    })
  }
  expect(logs).toEqual([])
})

test('an ascending record older than the newest by more than the lookback says by how much, and takes back the checkpoints', () => {
  const logs: string[] = []
  const settings = incremental({ param: 'since', order: 'asc', lookbackSeconds: 3600 })
  const cursor = cursorOf({ incremental: settings }, logs)
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [
      [pr(1, day(1, 0)), pr(2, day(1, 4))],
      [pr(3, day(1, 1)), pr(4, day(1, 9))],
    ])
    expect(result).toEqual({
      kept: [
        [1, 2],
        [3, 4],
      ],
      checkpoints: [day(1, 0), 'cleared'],
      end: day(1, 9),
    })
  }
  expect(logs).toEqual([
    "streams.pulls: records aren't in ascending updated_at order: #3 (updated_at 2026-01-01T01:00:00.000Z) is 3 h " +
      "older than the newest record before it, so it checkpoints only at the end of the read. If the API's order is " +
      'only ever off by about that much, set incremental.lookbackSeconds above it (e.g. 10800) to keep checkpointing ' +
      'as it reads.',
  ])
})

test('an ascending read out of order after checkpointing puts the cursor back to the saved one, and saves its end', () => {
  const settings = incremental({ param: 'since', order: 'asc' })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(2), startMs: ms(day(1)) } })
  const checkpoints: unknown[] = []
  for (const _ of cursor.reads()) {
    for (const page of [
      [pr(1, day(3)), pr(2, day(4))],
      [pr(3, day(5))],
      [pr(4, day(2, 12)), pr(5, day(6))],
      [pr(6, day(7))],
    ]) {
      checkpoints.push(cursor.page(page).checkpoint)
    }
    checkpoints.push(cursor.endRead())
  }
  expect(checkpoints.filter(Boolean)).toEqual([
    { cursor: day(3), startMs: ms(day(1)) },
    { cursor: day(4), startMs: ms(day(1)) },
    { cursor: day(2), startMs: ms(day(1)) },
    { cursor: day(7), startMs: ms(day(1)) },
  ])
})

test('a window found out of order after checkpointing puts the cursor back to where that window started', () => {
  const settings = incremental({ param: 'since', endParam: 'until', step: 'P2D', order: 'asc' })
  const cursor = cursorOf({ incremental: settings, nowMs: ms(day(5)), startMs: () => ms(day(1)) })
  const served = [
    [[pr(1, day(1)), pr(2, day(2))]],
    [[pr(3, day(3)), pr(4, day(4))], [pr(5, day(4, 12))], [pr(6, day(3, 1))]],
  ]
  const results = []
  for (const _ of cursor.reads()) results.push(readPages(cursor, served[results.length]!))
  expect(results.map((result) => [result.checkpoints, result.end])).toEqual([
    [[day(1)], day(2)],
    [[day(3), day(4), day(2)], day(4, 12)],
  ])
})

test('a read in windows goes from the cursor less the lookback to now, and keeps one copy of a record on a bound', () => {
  const settings = incremental({ param: 'since', endParam: 'until', step: 'P1D', lookbackSeconds: 3600 })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(7, 1) }, nowMs: ms(day(9)) })
  const served = [
    [pr(1, day(7)), pr(2, day(7, 12)), pr(3, day(8))],
    [pr(3, day(8)), pr(2, day(8, 6)), pr(4, day(9))],
  ]
  const reads = []
  const results = []
  for (const read of cursor.reads()) {
    results.push(readPages(cursor, [served[reads.length]!]))
    reads.push(read)
  }
  expect(reads).toEqual([
    { startMs: ms(day(7)), endMs: ms(day(8)) },
    { startMs: ms(day(8)), endMs: ms(day(9)) },
  ])
  expect(results).toEqual([
    { kept: [[1, 2, 3]], checkpoints: [], end: day(8) },
    { kept: [[2, 4]], checkpoints: [], end: day(9) },
  ])
  expect(cursor.windows).toBe(2)
})

test("a record on a window bound that changed since is kept at the next window's start", () => {
  const settings = incremental({ param: 'since', endParam: 'until', step: 'P1D' })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(7) }, nowMs: ms(day(9)) })
  const served = [
    [pr(1, day(7, 12)), pr(2, day(8))],
    [pr(2, day(8, 6)), pr(3, day(9))],
  ]
  const kept: unknown[][][] = []
  for (const _ of cursor.reads()) kept.push(readPages(cursor, [served[kept.length]!]).kept)
  expect(kept).toEqual([[[1, 2]], [[2, 3]]])
})

test('a first sync in windows starts at the stream start, and without one reads a single window to now', () => {
  const settings = incremental({ param: 'since', endParam: 'until', step: 'P1D' })
  const fromStart = cursorOf({ incremental: settings, nowMs: ms(day(3)), startMs: () => ms(day(1)) })
  expect([...fromStart.reads()]).toEqual([
    { startMs: ms(day(1)), endMs: ms(day(2)) },
    { startMs: ms(day(2)), endMs: ms(day(3)) },
  ])
  const unbounded = cursorOf({
    incremental: incremental({ param: 'since', endParam: 'until' }),
    nowMs: ms(day(3)),
  })
  expect([...unbounded.reads()]).toEqual([{ endMs: ms(day(3)) }])
  expect(unbounded.windows).toBe(1)
})

test('a first sync not in windows starts at the stream start too, and a later one from the cursor', () => {
  const settings = incremental({ param: 'since' })
  const first = cursorOf({ incremental: settings, startMs: () => ms(day(1)) })
  expect([...first.reads()]).toEqual([{ startMs: ms(day(1)) }])
  expect(first.windows).toBe(0)
  const later = cursorOf({ incremental: settings, saved: { cursor: day(5) }, startMs: () => ms(day(1)) })
  expect([...later.reads()]).toEqual([{ startMs: ms(day(5)) }])
})

test('a start moved earlier reads from it, checkpoints with the old start until the read completes, then saves the new one', () => {
  const settings = incremental({ param: 'since', order: 'asc' })
  const saved = { cursor: day(5), startMs: ms(day(3)) }
  const cursor = cursorOf({ incremental: settings, saved, startMs: () => ms(day(1)) })
  const checkpoints: unknown[] = []
  for (const read of cursor.reads()) {
    expect(read).toEqual({ startMs: ms(day(1)) })
    for (const page of [[pr(1, day(1)), pr(2, day(2))], [pr(3, day(5))], [pr(4, day(6))], [pr(5, day(7))]]) {
      checkpoints.push(cursor.page(page).checkpoint)
    }
    checkpoints.push(cursor.endRead())
  }
  expect(checkpoints.filter(Boolean)).toEqual([
    { cursor: day(5), startMs: ms(day(3)) },
    { cursor: day(6), startMs: ms(day(3)) },
    { cursor: day(7), startMs: ms(day(1)) },
  ])
})

test('a start moved earlier on a read with nothing new still saves the new start once the read completes', () => {
  const cursor = cursorOf({
    incremental: incremental({ param: 'since', order: 'asc' }),
    saved: { cursor: day(5), startMs: ms(day(3)) },
    startMs: () => ms(day(1)),
  })
  for (const _ of cursor.reads()) cursor.page([pr(1, day(2))])
  expect(cursor.endRead()).toEqual({ cursor: day(5), startMs: ms(day(1)) })
})

test("a start that can't be rendered beside a saved cursor reads from the cursor, as before starts were remembered", () => {
  const cursor = cursorOf({
    incremental: incremental({ param: 'since' }),
    saved: { cursor: day(5), startMs: ms(day(3)) },
    startMs: () => {
      throw new Error('no start')
    },
  })
  expect([...cursor.reads()]).toEqual([{ startMs: ms(day(5)) }])
})

test('a read that sees only records from the lookback leaves the cursor where it was', () => {
  const settings = incremental({ param: 'since', order: 'asc', lookbackSeconds: 86_400 })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(5) } })
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [[pr(1, day(4, 1)), pr(2, day(4, 2))], [pr(3, day(4, 3))]])
    expect(result).toEqual({ kept: [[1, 2], [3]], checkpoints: [], end: undefined })
  }
})

test('a read from the saved cursor may checkpoint at it once, and only past it after that', () => {
  const settings = incremental({ param: 'since', order: 'asc' })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(5) } })
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [[pr(1, day(5)), pr(2, day(6))], [pr(3, day(6))], [pr(4, day(7))]])
    expect(result).toEqual({ kept: [[1, 2], [3], [4]], checkpoints: [day(5), day(6)], end: day(7) })
  }
})

test('a cursor is behind the saved one by its time, whatever offset the API writes it with', () => {
  const settings = incremental({ param: 'since', order: 'asc' })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: '2026-01-05T12:00:00Z' } })
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [
      [pr(1, '2026-01-05T09:30:00-03:00'), pr(2, '2026-01-05T13:00:00+00:00')],
    ])
    expect(result).toEqual({
      kept: [[1, 2]],
      checkpoints: ['2026-01-05T09:30:00-03:00'],
      end: '2026-01-05T13:00:00+00:00',
    })
  }
  const behind = cursorOf({ incremental: settings, saved: { cursor: '2026-01-05T12:00:00Z' } })
  for (const _ of behind.reads()) {
    expect(readPages(behind, [[pr(1, '2026-01-05T11:00:00+00:00')]]).end).toBeUndefined()
  }
})

test('a cursor without a zone is UTC, whatever the machine’s time zone', () => {
  const zoneInEffect = Intl.DateTimeFormat().resolvedOptions().timeZone
  process.env.TZ = 'Europe/Berlin'
  try {
    const cursor = cursorOf({ incremental: incremental(), saved: { cursor: '2026-01-05 10:00:00' } })
    for (const read of cursor.reads()) {
      expect(read).toEqual({ startMs: Date.UTC(2026, 0, 5, 10) })
      const result = readPages(cursor, [[pr(1, '2026-01-05T09:30:00Z'), pr(2, '2026-01-05 10:30:00')]])
      expect(result).toEqual({ kept: [[2]], checkpoints: [], end: '2026-01-05 10:30:00' })
    }
  } finally {
    process.env.TZ = zoneInEffect
  }
})

test('cursors that are not times are compared as they came', () => {
  const cursor = cursorOf({ incremental: incremental({ param: 'since', order: 'asc' }) })
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [[pr(1, 'a'), pr(2, 'b')], [pr(3, 'c')]])
    expect(result).toEqual({ kept: [[1, 2], [3]], checkpoints: ['a', 'b'], end: 'c' })
  }
  const logs: string[] = []
  const settings = incremental({ param: 'since', order: 'asc', lookbackSeconds: 3600 })
  const misordered = cursorOf({ incremental: settings }, logs)
  for (const _ of misordered.reads()) {
    const result = readPages(misordered, [
      [pr(1, 'a'), pr(2, 'c')],
      [pr(3, 'b'), pr(4, 'd')],
    ])
    expect(result).toEqual({
      kept: [
        [1, 2],
        [3, 4],
      ],
      checkpoints: ['a', 'cleared'],
      end: 'd',
    })
  }
  expect(logs).toEqual([
    "streams.pulls: records aren't in ascending updated_at order: #3 (updated_at b) is out of order, so it " +
      'checkpoints only at the end of the read.',
  ])
})

test('a window of only records from the lookback leaves the cursor where it was, and the next window moves it on', () => {
  const settings = incremental({ param: 'since', endParam: 'until', step: 'P1D', lookbackSeconds: 86_400 })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(5) }, nowMs: ms(day(6)) })
  const served = [[pr(1, day(4, 12))], [pr(2, day(5, 12))]]
  const ends = []
  for (const _ of cursor.reads()) ends.push(readPages(cursor, [served[ends.length]!]).end)
  expect(ends).toEqual([undefined, day(5, 12)])
})

test("a saved cursor that can't be read reads everything, and says so", () => {
  const logs: string[] = []
  const cursor = cursorOf(
    { incremental: incremental({ order: 'desc' }), saved: { cursor: 'last tuesday' } },
    logs,
  )
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [[pr(2, day(2))], [pr(1, day(1))]])
    expect(result).toEqual({ kept: [[2], [1]], checkpoints: [], end: day(2) })
  }
  expect(logs).toEqual([
    `streams.pulls: couldn't read the saved cursor "last tuesday", so it reads everything`,
  ])
})

test('a stream that skips records with no cursor value drops them, on a first sync too', () => {
  const cursor = cursorOf({ incremental: incremental({ order: 'desc', missingCursor: 'skip' }) })
  for (const _ of cursor.reads()) {
    const result = readPages(cursor, [[pr(3, day(3)), pr(2, null)], [pr(1, day(1))]])
    expect(result).toEqual({ kept: [[3], [1]], checkpoints: [], end: day(3) })
  }
})

test('a stream that fails on a record with no cursor value names the record and the field', () => {
  const settings = incremental({ param: 'since', order: 'asc', missingCursor: 'fail' })
  const cursor = cursorOf({ incremental: settings, saved: { cursor: day(1) } })
  for (const _ of cursor.reads()) {
    expect(cursor.page([pr(3, day(3))]).keep).toHaveLength(1)
    expect(() => cursor.page([pr(4, day(4)), { id: 5 }])).toThrow(
      'streams.pulls: #5 has no updated_at, and incremental.missingCursor is "fail". If some records never have ' +
        'one, set missingCursor to "keep" or "skip"; otherwise check that cursorField names the right column.',
    )
  }
})

test('the error for a record with no cursor value masks a secret in the key that names the record', () => {
  const settings = incremental({ missingCursor: 'fail' })
  const cursor = cursorOf({ incremental: settings, secrets: { token: 'tok-SECRET-1' } })
  for (const _ of cursor.reads()) {
    expect(() => cursor.page([{ id: 'tok-SECRET-1' }])).toThrow('streams.pulls: #*** has no updated_at')
  }
})
