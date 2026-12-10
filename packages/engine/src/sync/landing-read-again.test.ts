import { afterEach, describe, expect, test } from 'bun:test'
import type { ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import { cleanup } from '../testing/harness.ts'
import { issueRows, issues, labelRows, openWith, records, sync } from './landing-fixtures.ts'

afterEach(cleanup)

describe('records read again in append', () => {
  const issue = (number: number, title: string, labels?: string[]) => ({
    repository: 'acme/api',
    number,
    title,
    ...(labels ? { labels } : {}),
  })

  const cursored = (stream: StreamSchema): StreamSchema => ({
    ...stream,
    columns: { ...stream.columns, updated_at: 'TIMESTAMP' },
    jsonSchema: {
      type: 'object',
      properties: {
        ...stream.jsonSchema?.properties,
        updated_at: { type: ['null', 'string'], format: 'date-time' },
      },
    },
    cursorField: 'updated_at',
  })

  test('a stream without a cursor field appends every record it reads, repeats included', async () => {
    const engine = await openWith(issues('incremental'), 'append')
    await sync(engine, records([issue(1, 'One', ['bug'])]))
    await sync(engine, records([issue(1, 'One', ['bug'])]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#1 One'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/api#1 bug'])
  })

  test('a record that lost an item at the same cursor is appended, with the items it has now', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    await sync(engine, records([issue(1, 'One', ['bug', 'p1'])]))
    const lost = await sync(engine, records([issue(1, 'One', ['bug'])]))
    expect(lost.changedTables).not.toEqual([])
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#1 One'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/api#1 bug', 'acme/api#1 p1'])
  })

  test("a record with items is appended when the live versions of its key can't be told apart", async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    await sync(engine, records([issue(1, 'One', ['bug']), issue(1, 'One', ['p1'])]))
    await sync(engine, records([issue(1, 'One', ['bug', 'p1'])]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#1 One', 'acme/api#1 One'])
  })

  test('the versions of a key committed together are told apart when the stream has a field named rowid', async () => {
    const stream = cursored(issues('incremental'))
    const withRowid: StreamSchema = {
      ...stream,
      columns: { ...stream.columns, rowid: 'VARCHAR' },
      jsonSchema: {
        type: 'object',
        properties: { ...stream.jsonSchema?.properties, rowid: { type: ['null', 'string'] } },
      },
    }
    const engine = await openWith(withRowid, 'append')
    const same = (labels: string[]) => ({ ...issue(1, 'One', labels), rowid: 'r' })
    await sync(engine, records([same(['bug']), same(['p1'])]))
    await sync(engine, records([same(['bug', 'p1'])]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#1 One', 'acme/api#1 One'])
  })

  test('a sync with no API changes appends nothing and leaves the revision', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    await sync(engine, records([issue(1, 'One', ['bug']), issue(2, 'Two')]))
    const again = await sync(engine, records([issue(2, 'Two')]))
    const third = await sync(engine, records([issue(1, 'One', ['bug']), issue(2, 'Two')]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
    expect(again.changedTables).toEqual([])
    expect(third.changedTables).toEqual([])
  })

  test('a record that changed at the boundary is still appended, with its items', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    await sync(engine, records([issue(1, 'One', ['bug'])]))
    await sync(engine, records([issue(1, 'One', ['bug', 'p1']), issue(1, 'Renamed', ['bug'])]))
    expect((await issueRows(engine)).sort()).toEqual([
      'acme/api#1 One',
      'acme/api#1 One',
      'acme/api#1 Renamed',
    ])
    expect(await labelRows(engine)).toEqual([
      'acme/api#1 bug',
      'acme/api#1 bug',
      'acme/api#1 bug',
      'acme/api#1 p1',
    ])
  })

  test('a record listed twice in one read is stored once, with its items, every sync', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    const listing = records([issue(1, 'One', ['bug']), issue(1, 'One', ['bug']), issue(2, 'Two')])
    await sync(engine, listing)
    await sync(engine, listing)
    const third = await sync(engine, listing)
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#2 Two'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])
    expect(third.changedTables).toEqual([])
  })

  test('a key listed twice in one read with different items keeps both', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    await sync(engine, records([issue(1, 'One', ['bug']), issue(1, 'One', ['p1'])]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#1 One'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug', 'acme/api#1 p1'])
  })

  test('a tombstone listed twice in one read is stored once', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    const deleted = { ...issue(1, 'One'), _deleted: true }
    await sync(engine, { type: 'records', records: [deleted, deleted] })
    expect(await issueRows(engine)).toEqual(['acme/api#1 One (deleted)'])
  })

  test('a stream without a key keeps every record, the cursor boundary read again included', async () => {
    const stream = cursored(issues('incremental', []))
    const engine = await openWith(stream, 'append')
    const view = (number: number, title: string) => ({ repository: 'acme/api', number, title })
    await sync(engine, records([view(1001, '/a'), view(1002, '/home')]))
    await sync(engine, records([view(1002, '/home'), view(1003, '/b')]))
    expect(await issueRows(engine)).toEqual([
      'acme/api#1001 /a',
      'acme/api#1002 /home',
      'acme/api#1002 /home',
      'acme/api#1003 /b',
    ])
  })

  test('with a cursor, repeats at the lowest cursor read and without one are dropped, a change still lands', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    const at = (number: number, title: string, updated_at: string | null) => ({
      repository: 'acme/api',
      number,
      title,
      updated_at,
    })
    const page = (...list: ReturnType<typeof at>[]): ReadMessage => ({ type: 'records', records: list })
    await sync(
      engine,
      page(at(1, 'One', '2026-01-01T00:00:00Z'), at(2, 'Two', '2026-01-02T00:00:00Z'), at(3, 'Three', null)),
    )
    const again = await sync(
      engine,
      page(at(2, 'Two', '2026-01-02T00:00:00Z'), at(3, 'Three', null), at(1, 'One', '2026-01-01T00:00:00Z')),
    )
    expect(again.changedTables).toEqual([])
    await sync(engine, page(at(2, 'Two', '2026-01-02T00:00:00Z'), at(2, 'Two!', '2026-01-02T00:00:00Z')))
    expect((await issueRows(engine)).sort()).toEqual([
      'acme/api#1 One',
      'acme/api#2 Two',
      'acme/api#2 Two!',
      'acme/api#3 Three',
    ])
  })

  test('a tombstone read again is a repeat too', async () => {
    const engine = await openWith(cursored(issues('incremental')), 'append')
    const one = issue(1, 'One')
    const tombstone: ReadMessage = { type: 'records', records: [{ ...one, _deleted: true }] }
    await sync(engine, records([one]), tombstone)
    const again = await sync(engine, tombstone)
    expect((await issueRows(engine)).sort()).toEqual(['acme/api#1 One', 'acme/api#1 One (deleted)'])
    expect(again.changedTables).toEqual([])
  })
})
