import { afterEach, describe, expect, test } from 'bun:test'
import type { ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import { qualified } from '../db/sql.ts'
import type { WriteMode } from '../shared/types.ts'
import { cleanup, duckdbOf } from '../testing/harness.ts'
import { feed, issueRows, issues, labelRows, openWith, records, sync } from './landing-fixtures.ts'

afterEach(cleanup)

describe('skipped partitions keep their rows', () => {
  const both = [
    { repository: 'acme/api', number: 1, title: 'Api one' },
    { repository: 'acme/api', number: 2, title: 'Api two' },
    { repository: 'acme/web', number: 1, title: 'Web one' },
  ]

  test('merge marks nothing deleted in a skipped partition, and the others still reconcile', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(both))
    await sync(engine, records([both[0]!]), { type: 'skipped', partition: { repository: 'acme/web' } })
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Api one',
      'acme/api#2 Api two (deleted)',
      'acme/web#1 Web one',
    ])
  })

  test('a skip of unknown partitions marks nothing deleted at all', async () => {
    const engine = await openWith(issues('snapshot'))
    await sync(engine, records(both))
    await sync(engine, { type: 'skipped' }, records([both[0]!]))
    expect(await issueRows(engine)).toEqual([
      'acme/api#1 Api one',
      'acme/api#2 Api two',
      'acme/web#1 Web one',
    ])
  })

  test("overwrite carries a skipped partition's rows, and its items, into the new table", async () => {
    const engine = await openWith(issues('snapshot'), 'overwrite')
    await sync(
      engine,
      records([
        { repository: 'acme/api', number: 1, title: 'Api one', labels: ['bug'] },
        { repository: 'acme/web', number: 1, title: 'Web one', labels: ['ui'] },
      ]),
    )
    const [before] = await duckdbOf(engine).rows<{ at: string }>(
      `select _synced_at::varchar as at from test.issue where repository = 'acme/web'`,
    )
    await sync(engine, records([{ repository: 'acme/api', number: 3, title: 'Api three', labels: ['p1'] }]), {
      type: 'skipped',
      partition: { repository: 'acme/web' },
    })
    expect(await issueRows(engine)).toEqual(['acme/api#3 Api three', 'acme/web#1 Web one'])
    expect(await labelRows(engine)).toEqual(['acme/api#3 p1', 'acme/web#1 ui'])
    const [after] = await duckdbOf(engine).rows<{ at: string }>(
      `select _synced_at::varchar as at from test.issue where repository = 'acme/web'`,
    )
    expect(after).toEqual(before!)
  })

  test('overwrite keeps the table as it was when the whole stream was skipped, and the run says so', async () => {
    const engine = await openWith(issues('snapshot', []), 'overwrite')
    await sync(engine, records(both))
    const skipped = await sync(engine, records([both[0]!]), { type: 'skipped' })
    const rows = await duckdbOf(engine).rows<{ n: number }>(
      `select count(*)::int as n from ${qualified('test', 'issue')}`,
    )
    expect(rows[0]!.n).toBe(3)
    expect(skipped.warnings).toHaveLength(1)
    expect(skipped.warnings[0]).toContain('issue: the read skipped the whole stream')
  })

  test("overwrite carries a skipped partition's rows when the old table lacks a column the new read has", async () => {
    const engine = await openWith(issues('snapshot', ['repository', 'number'], ['title']), 'overwrite')
    await sync(engine, records(both.map(({ repository, number }) => ({ repository, number }))))
    feed.stream = issues('snapshot', ['repository', 'number'])
    await sync(engine, records([{ repository: 'acme/api', number: 3, title: 'Api three' }]), {
      type: 'skipped',
      partition: { repository: 'acme/web' },
    })
    expect(await issueRows(engine)).toEqual(['acme/api#3 Api three', 'acme/web#1 null'])
  })

  test('a row carried over keeps its _deleted mark', async () => {
    const engine = await openWith(issues('snapshot'), 'overwrite')
    const web: ReadMessage = { type: 'records', records: [{ ...both[2]!, _deleted: true }] }
    await sync(engine, records([both[0]!]), web)
    expect(await issueRows(engine)).toContain('acme/web#1 Web one (deleted)')
    await sync(engine, records([both[0]!]), { type: 'skipped', partition: { repository: 'acme/web' } })
    expect(await issueRows(engine)).toEqual(['acme/api#1 Api one', 'acme/web#1 Web one (deleted)'])
  })
})

describe('partitions over a number column', () => {
  const reports = (syncMode: StreamSchema['syncMode']): StreamSchema => ({
    name: 'issue',
    primaryKey: ['year', 'id'],
    columns: { year: 'DOUBLE', id: 'BIGINT' },
    jsonSchema: { type: 'object', properties: { year: { type: 'number' }, id: { type: 'integer' } } },
    syncMode,
  })
  const of = (...years: number[]): ReadMessage => ({
    type: 'records',
    records: years.map((year) => ({ year, id: 1 })),
  })
  const listed = (...years: string[]): ReadMessage => ({
    type: 'partitions',
    partitions: years.map((year) => ({ year })),
  })
  async function liveYears(engine: Engine, mode: WriteMode) {
    const active = mode === 'append_history' ? ' and _active' : ''
    const rows = await duckdbOf(engine).rows<{ year: number }>(
      `select distinct year::int as year from test.issue where _deleted is distinct from true${active} order by year`,
    )
    return rows.map((row) => row.year)
  }

  test.each(['merge', 'append', 'append_history'] as const)(
    'in %s its rows stay live until the value is removed from the setting',
    async (mode) => {
      const engine = await openWith(reports('incremental'), mode)
      await sync(engine, of(2024, 2025), listed('2024', '2025'))
      expect(await liveYears(engine, mode)).toEqual([2024, 2025])
      await sync(engine, of(2024), listed('2024', '2025'))
      expect(await liveYears(engine, mode)).toEqual([2024, 2025])
      await sync(engine, listed('2024'))
      expect(await liveYears(engine, mode)).toEqual([2024])
    },
  )

  test.each(['merge', 'append', 'append_history'] as const)(
    'in %s a row from before the stream was partitioned is never marked removed',
    async (mode) => {
      const unpartitioned: StreamSchema = {
        name: 'issue',
        primaryKey: ['id'],
        columns: { id: 'BIGINT' },
        jsonSchema: { type: 'object', properties: { id: { type: 'integer' } } },
        syncMode: 'incremental',
      }
      const engine = await openWith(unpartitioned, mode)
      await sync(engine, { type: 'records', records: [{ id: 1 }] })

      feed.stream = { ...reports('incremental'), primaryKey: ['id'] }
      const partitioned = [
        { year: 2024, id: 2 },
        { year: 2025, id: 3 },
      ]
      await sync(engine, { type: 'records', records: partitioned }, listed('2024', '2025'))
      await sync(engine, listed('2024'))
      const active = mode === 'append_history' ? ' and _active' : ''
      const live = await duckdbOf(engine).rows<{ id: number; year: number | null }>(
        `select id::int as id, year::int as year from test.issue
         where _deleted is distinct from true${active} order by id`,
      )
      expect(live).toEqual([
        { id: 1, year: null },
        { id: 2, year: 2024 },
      ])
    },
  )

  test('a skipped one keeps its rows from reconciliation in merge', async () => {
    const engine = await openWith(reports('snapshot'), 'merge')
    await sync(engine, of(2024, 2025))
    await sync(engine, of(2024), { type: 'skipped', partition: { year: '2025' } })
    expect(await liveYears(engine, 'merge')).toEqual([2024, 2025])
  })

  test('a skipped one is carried into the new table in overwrite', async () => {
    const engine = await openWith(reports('snapshot'), 'overwrite')
    await sync(engine, of(2024, 2025))
    await sync(engine, of(2024), { type: 'skipped', partition: { year: '2025' } })
    expect(await liveYears(engine, 'overwrite')).toEqual([2024, 2025])
  })
})
