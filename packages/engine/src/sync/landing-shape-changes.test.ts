import type { ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import { cleanup, owner } from '../testing/harness.ts'
import {
  columnsOf,
  feed,
  issueRows,
  issues,
  openWith,
  records,
  setMode,
  stored,
  sync,
  titled,
  titles,
  titleType,
} from './landing-fixtures.ts'

afterEach(cleanup)

const both = [
  { repository: 'acme/api', number: 1, title: 'One' },
  { repository: 'acme/api', number: 2, title: 'Two' },
]

describe('a column the connector no longer declares', () => {
  test.each(['overwrite', 'merge'] as const)(
    'stays in a %s table, NULL in the rows read from then on',
    async (mode) => {
      const engine = await openWith(issues('snapshot', mode === 'overwrite' ? [] : undefined), mode)
      await sync(engine, records(both))
      feed.stream = issues('snapshot', mode === 'overwrite' ? [] : undefined, ['title'])
      const later = await sync(engine, records(both))
      expect(later.status).toBe('succeeded')
      expect(await columnsOf(engine, 'issue')).toContain('title')
      expect(await issueRows(engine)).toEqual(['acme/api#1 null', 'acme/api#2 null'])
    },
  )

  test('stays when a changed mode rebuilds the table', async () => {
    const engine = await openWith(issues('snapshot'), 'merge')
    await sync(engine, records(both))
    feed.stream = issues('snapshot', undefined, ['title'])
    await setMode(engine, 'overwrite')
    await sync(engine, records(both))
    expect(await columnsOf(engine, 'issue')).toContain('title')
    expect(await issueRows(engine)).toEqual(['acme/api#1 null', 'acme/api#2 null'])
  })
})

describe('a stream whose shape is read again when it changes', () => {
  const readAgain = (stream: StreamSchema): StreamSchema => ({ ...stream, onShapeChange: 'read-again' })
  const upTo = (after: number): ReadMessage => ({ type: 'checkpoint', state: { after } })
  const notes = async (engine: Engine) => (await engine.syncHistory(owner, 'test', 1))[0]?.notes ?? []

  test('a changed type reads it again from nothing into a column of the new type, and the run says why', async () => {
    const engine = await openWith(readAgain(titled('BIGINT')), 'merge')
    await sync(engine, titles(5, 6), upTo(2))
    feed.stream = readAgain(titled('VARCHAR'))
    const changed = await sync(engine, titles('abc'), upTo(1))
    expect(changed.status).toBe('succeeded')
    expect(changed.warnings).toEqual([])
    expect(feed.state).toBeUndefined()
    expect(await titleType(engine)).toBe('VARCHAR')
    expect(await stored(engine)).toEqual([{ number: 1, title: 'abc', errors: null }])
    expect(await notes(engine)).toContain(
      'issue: the column title changed from BIGINT to VARCHAR, so the stream is read again whole into a table of ' +
        'its new shape. The table keeps its rows until that read completes.',
    )
    await sync(engine, titles('def'), upTo(1))
    expect(feed.state).toEqual({ after: 1 })
  })

  test('a changed primary key reads it again from nothing, so no row stays under the old key', async () => {
    const engine = await openWith(readAgain(issues('snapshot')), 'merge')
    await sync(engine, records(both), upTo(2))
    feed.stream = readAgain(issues('snapshot', ['number']))
    await sync(engine, records([both[0]!]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
    expect(await notes(engine)).toContain(
      'issue: the primary key changed from (repository, number) to (number), so the stream is read again whole ' +
        'into a table of its new shape. The table keeps its rows until that read completes.',
    )
    await sync(engine, records(both))
    expect(await notes(engine)).toEqual([])
  })

  test('a dropped primary key makes it a stream read whole on every sync, replacing its table', async () => {
    const engine = await openWith(readAgain(issues('snapshot')))
    await sync(engine, records(both))
    feed.stream = readAgain(issues('snapshot', []))
    await sync(engine, records([both[1]!]))
    expect(await issueRows(engine)).toEqual(['acme/api#2 Two'])
    expect(await notes(engine)).toContain(
      'issue: the primary key (repository, number) was dropped, so from now on the stream is read whole on every ' +
        'sync and replaces its table. The table keeps its rows until that read completes.',
    )
    await sync(engine, records([both[0]!]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
  })

  test('an added primary key reads it again into a table merged on that key', async () => {
    const engine = await openWith(readAgain(issues('snapshot', [])))
    await sync(engine, records(both))
    feed.stream = readAgain(issues('snapshot', ['number']))
    await sync(engine, records(both))
    expect(await notes(engine)).toContain(
      'issue: the primary key (number) was added, so the stream is read again whole into a table of its new ' +
        'shape. The table keeps its rows until that read completes.',
    )
    await sync(engine, records([{ ...both[0]!, title: 'One, edited' }]))
    expect(await issueRows(engine)).toEqual(['acme/api#1 One, edited', 'acme/api#2 Two (deleted)'])
  })

  test('a read again that fails keeps the table as it was, and the next sync reads it again', async () => {
    const engine = await openWith(readAgain(titled('BIGINT')), 'merge')
    await sync(engine, titles(5, 6))
    feed.stream = readAgain(titled('VARCHAR'))
    feed.fail = true
    expect((await sync(engine, titles('abc'), upTo(1))).status).toBe('failed')
    feed.fail = false
    expect(await titleType(engine)).toBe('BIGINT')
    expect(await stored(engine)).toHaveLength(2)
    await sync(engine, titles('abc'))
    expect(feed.state).toBeUndefined()
    expect(await titleType(engine)).toBe('VARCHAR')
    expect(await stored(engine)).toEqual([{ number: 1, title: 'abc', errors: null }])
  })

  test.each(['append_history', 'append'] as const)(
    'in %s it keeps its table, whose earlier rows a read again would lose, and warns of the stored type',
    async (mode) => {
      const engine = await openWith(readAgain(titled('BIGINT')), mode)
      await sync(engine, titles(5))
      feed.stream = readAgain(titled('VARCHAR'))
      const changed = await sync(engine, titles('abc'), upTo(1))
      expect(changed.warnings).toHaveLength(1)
      expect(await titleType(engine)).toBe('BIGINT')
      expect(await stored(engine)).toHaveLength(2)
    },
  )

  test('a key change read again in merge waits while any partition is skipped, keeping the old rows', async () => {
    const engine = await openWith(readAgain(issues('snapshot')), 'merge')
    await sync(
      engine,
      records([
        { repository: 'acme/api', number: 1, title: 'Api one' },
        { repository: 'acme/web', number: 1, title: 'Web one' },
      ]),
    )
    feed.stream = readAgain(issues('snapshot', ['number']))
    const waited = await sync(
      engine,
      records([{ repository: 'acme/api', number: 1, title: 'Api one again' }]),
      {
        type: 'skipped',
        partition: { repository: 'acme/web' },
      },
    )
    expect(waited.status).toBe('succeeded')
    expect(waited.warnings).toEqual([
      'issue: the primary key changed from (repository, number) to (number), so its tables are built on a new key, ' +
        "but the read skipped repository acme/web, whose rows can't be carried onto it. The tables keep what the " +
        'last complete sync left, and the rows read this time were discarded. The new key lands once a read skips ' +
        "nothing: fix what made it skip (the connector log says why), or remove the value from the source's settings.",
    ])
    expect(await issueRows(engine)).toEqual(['acme/api#1 Api one', 'acme/web#1 Web one'])
  })

  test('a stream that keeps its table still keeps the stored type', async () => {
    const engine = await openWith(titled('BIGINT'), 'merge')
    await sync(engine, titles(5))
    feed.stream = titled('VARCHAR')
    const changed = await sync(engine, titles('abc'))
    expect(changed.warnings).toHaveLength(1)
    expect(await titleType(engine)).toBe('BIGINT')
  })
})
