import { describe, expect, test } from 'bun:test'
import { PartitionCursor, type AnchorWindow, type PartitionCursorOptions } from './partition-cursor.ts'
import type { StreamSpec } from './spec.ts'

type Incremental = NonNullable<StreamSpec['incremental']>

const day = (n: number, hours = 0) => new Date(Date.UTC(2026, 0, n, hours)).toISOString()
const ms = (text: string) => Date.parse(text)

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

function cursorOf(options: Partial<PartitionCursorOptions> & { incremental: Incremental }) {
  return new PartitionCursor({
    label: 'streams.reports',
    primaryKey: ['id'],
    partition: {},
    saved: {},
    nowMs: ms(day(10)),
    startMs: () => undefined,
    log: () => {},
    secrets: {},
    ...options,
  })
}

describe('PartitionCursor anchorWindow planning', () => {
  test('anchors a live-end window across a later nowMs and preserves earlier windows before anchor start', () => {
    const anchorWindow: AnchorWindow = {
      startMs: ms(day(2)),
      endMs: ms(day(2, 23)),
      liveEnd: true,
    }
    const cursor = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until', step: 'P1D' }),
      nowMs: ms(day(3, 1)),
      startMs: () => ms(day(1)),
      anchorWindow,
    })
    expect([...cursor.reads()]).toEqual([
      { startMs: ms(day(1)), endMs: ms(day(2)) },
      { startMs: ms(day(2)), endMs: ms(day(2, 23)) },
    ])
  })

  test('appends trailing windows up to nowMs after a non-live anchorWindow', () => {
    const anchorWindow: AnchorWindow = {
      startMs: ms(day(2)),
      endMs: ms(day(3)),
      liveEnd: false,
    }
    const cursor = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until', step: 'P1D' }),
      saved: { cursor: day(2, 6), startMs: ms(day(1)) },
      nowMs: ms(day(4)),
      startMs: () => ms(day(1)),
      anchorWindow,
    })
    expect([...cursor.reads()]).toEqual([
      { startMs: ms(day(2)), endMs: ms(day(3)) },
      { startMs: ms(day(3)), endMs: ms(day(4)) },
    ])
  })

  test('anchors an unbounded read to anchorWindow.startMs', () => {
    const cursor = cursorOf({
      incremental: incremental({ param: 'since' }),
      saved: { cursor: day(2, 6) },
      anchorWindow: { startMs: ms(day(2)), endMs: ms(day(2, 12)), liveEnd: true },
    })
    expect([...cursor.reads()]).toEqual([{ startMs: ms(day(2)) }])
  })

  test('ignores anchorWindow when incremental.start moved earlier than saved.startMs', () => {
    const cursor = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until', step: 'P1D' }),
      saved: { cursor: day(3, 6), startMs: ms(day(3)) },
      nowMs: ms(day(4)),
      startMs: () => ms(day(1)),
      anchorWindow: { startMs: ms(day(3)), endMs: ms(day(3, 12)), liveEnd: true },
    })
    expect([...cursor.reads()]).toEqual([
      { startMs: ms(day(1)), endMs: ms(day(2)) },
      { startMs: ms(day(2)), endMs: ms(day(3)) },
      { startMs: ms(day(3)), endMs: ms(day(4)) },
    ])
  })

  test('ignores anchorWindow when saved.cursor is outside a closed anchor window or before anchorWindow.startMs', () => {
    const pastClosed = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until', step: 'P1D' }),
      saved: { cursor: day(2), startMs: ms(day(1)) },
      nowMs: ms(day(3)),
      startMs: () => ms(day(1)),
      anchorWindow: { startMs: ms(day(1)), endMs: ms(day(2)), liveEnd: false },
    })
    expect([...pastClosed.reads()]).toEqual([{ startMs: ms(day(2)), endMs: ms(day(3)) }])

    const beforeStart = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until', step: 'P1D' }),
      saved: { cursor: day(1, 12), startMs: ms(day(1)) },
      nowMs: ms(day(3)),
      startMs: () => ms(day(1)),
      anchorWindow: { startMs: ms(day(2)), endMs: ms(day(2, 18)), liveEnd: true },
    })
    expect([...beforeStart.reads()]).toEqual([
      { startMs: ms(day(1, 12)), endMs: ms(day(2, 12)) },
      { startMs: ms(day(2, 12)), endMs: ms(day(3)) },
    ])
  })

  test('honors a startless live-end anchorWindow even with a saved cursor, and validates anchor start against startMs when no cursor is saved', () => {
    const startlessLive = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until' }),
      saved: { cursor: day(2, 12) },
      nowMs: ms(day(3)),
      anchorWindow: { endMs: ms(day(2, 18)), liveEnd: true },
    })
    expect([...startlessLive.reads()]).toEqual([{ endMs: ms(day(2, 18)) }])

    const earlierThanStart = cursorOf({
      incremental: incremental({ param: 'since', endParam: 'until', step: 'P1D' }),
      nowMs: ms(day(4)),
      startMs: () => ms(day(2)),
      anchorWindow: { startMs: ms(day(1)), endMs: ms(day(2)), liveEnd: false },
    })
    expect([...earlierThanStart.reads()]).toEqual([
      { startMs: ms(day(2)), endMs: ms(day(3)) },
      { startMs: ms(day(3)), endMs: ms(day(4)) },
    ])
  })
})
