import { expect, test } from 'bun:test'
import type { SourceOverview } from '~/lib/engine'
import {
  failingStreams,
  failingWithoutTable,
  healthLine,
  healthNote,
  streamScript,
  tableCount,
  tableHealth,
  staleLine,
  updatedLine,
} from './stream-health'

type Table = SourceOverview['tables'][number]

const NOT_FOUND = 'streams.broken: HTTP 404 from https://api.example.com/nope'
const PARENT_FAILED = `streams.broken_detail: couldn't read its parent stream "broken": ${NOT_FOUND}`

const table = (name: string, stream: string | null, fields: Partial<Table> = {}): Table => ({
  name: `src.${name}`,
  revision: 1,
  rows: 3,
  changedAt: '2026-11-01T10:00:00.000Z',
  stream,
  updatedAt: '2026-11-07T10:00:00.000Z',
  ...fields,
})

const source = {
  streamHealth: [
    { stream: 'good', health: 'fresh', fixable: false },
    { stream: 'broken', health: 'behind', error: NOT_FOUND, fixable: false },
    { stream: 'broken_detail', health: 'behind', error: PARENT_FAILED, fixable: false },
    { stream: 'stuck', health: 'needs_you', error: 'streams.stuck: HTTP 500', fixable: false },
    { stream: 'note', health: 'off', fixable: false },
  ],
  tables: [
    table('good', 'good'),
    table('broken', 'broken'),
    table('broken_tags', 'broken'),
    table('stuck', 'stuck'),
  ],
} satisfies Pick<SourceOverview, 'streamHealth' | 'tables'>

test("each table shows its stream's health; a table no stream owns shows none", () => {
  expect(tableHealth(source, table('good', 'good'))).toEqual({
    stream: 'good',
    health: 'fresh',
    fixable: false,
  })
  expect(tableHealth(source, table('broken_tags', 'broken'))).toMatchObject({ health: 'behind' })
  expect(tableHealth(source, table('note', 'note'))).toEqual({
    stream: 'note',
    health: 'off',
    fixable: false,
  })
  expect(tableHealth(source, table('leftover', null))).toBeUndefined()
})

test('the streams behind or needing you are listed in order, and those with no table yet apart', () => {
  expect(failingStreams(source).map(({ stream }) => stream)).toEqual(['broken', 'broken_detail', 'stuck'])
  expect(failingWithoutTable(source).map(({ stream }) => stream)).toEqual(['broken_detail'])
})

test("the note counts the failing streams' tables, a stream with no table yet as one", () => {
  const [broken, brokenDetail, stuck] = failingStreams(source)
  expect(broken).toBeDefined()
  expect(brokenDetail).toBeDefined()
  expect(stuck).toBeDefined()
  expect(tableCount(source, [broken!, brokenDetail!])).toBe(3)
  expect(tableCount(source, [stuck!])).toBe(1)
  expect(tableCount(source, [])).toBe(0)
})

test('a failing stream says why, in the words of its health', () => {
  const [broken, , stuck] = failingStreams(source)
  expect(healthLine(broken!)).toBe(`broken didn't sync: ${NOT_FOUND}`)
  expect(healthLine(stuck!)).toBe('stuck needs you: streams.stuck: HTTP 500')
  expect(healthNote(broken!)).toBe(
    `The last sync didn't update this table: broken didn't sync: ${NOT_FOUND}. It keeps what earlier syncs stored.`,
  )
  expect(healthNote(stuck!)).toBe(
    'This table needs you: stuck needs you: streams.stuck: HTTP 500. Scheduled syncs leave it out until it is ' +
      'fixed; a sync by hand still tries it.',
  )
})

test('a table synced a minute ago with no new rows reads "updated 1m ago"', () => {
  const now = Date.parse('2026-11-07T10:01:00.000Z')
  expect(updatedLine(table('good', 'good'), now)).toBe('updated 1m ago')
  expect(updatedLine(table('good', 'good'), Date.parse('2026-11-07T13:10:00.000Z'))).toBe('updated 3h ago')
  expect(updatedLine(table('good', 'good'), Date.parse('2026-11-07T10:00:20.000Z'))).toBe('updated just now')
  expect(updatedLine(table('good', 'good', { updatedAt: null }), now)).toBeNull()
})

test('a table the last sync refreshed shows no time of its own; one it left behind does', () => {
  const now = Date.parse('2026-11-07T13:10:00.000Z')
  const synced = table('good', 'good', { updatedAt: '2026-11-07T10:00:00.000Z' })
  expect(staleLine(synced, '2026-11-07T09:59:00.000Z', now)).toBeNull()
  expect(staleLine(synced, '2026-11-07T12:00:00.000Z', now)).toBe('updated 3h ago')
  expect(staleLine(synced, undefined, now)).toBe('updated 3h ago')
  expect(staleLine(table('good', 'good', { updatedAt: null }), undefined, now)).toBeNull()
})

test('a stream that runs a script names its file, and says what the check found wrong in it', () => {
  const refused =
    'streams.export: export.js names fetch on line 2; a script sends requests with request, waits with wait ' +
    'and logs with log'
  const streams = [
    { name: 'item', script: 'item.js', problems: [] },
    { name: 'export', script: 'export.js', problems: [refused] },
    { name: 'tag', script: null, problems: [] },
  ]
  expect(streamScript(streams, 'item')).toEqual({
    file: 'item.js',
    note: 'Its requests are sent by the script item.js, beside connector.json',
    broken: false,
  })
  expect(streamScript(streams, 'export')).toEqual({ file: 'export.js', note: refused, broken: true })
  expect(streamScript(streams, 'tag')).toBeNull()
  expect(streamScript(streams, null)).toBeNull()
  expect(streamScript(null, 'item')).toBeNull()
})
