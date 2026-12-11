import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { normalizeStream, type ReadMessage } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import type { DeleteHandling, SourceDef } from '../shared/types.ts'
import { cleanup, duckdbOf, inProcess, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import {
  columnsOf,
  connector,
  feed,
  issueRows,
  issues,
  labelRows,
  records,
  sync,
} from './landing-fixtures.ts'

afterEach(cleanup)

async function liveIssueRows(engine: Engine) {
  const rows = await duckdbOf(engine).rows<{ repository: string; number: number; title: string | null }>(
    `select repository, number::int as number, title from test.issue order by repository, number`,
  )
  return rows.map((row) => `${row.repository}#${row.number} ${row.title}`)
}

async function openSource(syncMode: 'snapshot' | 'incremental', sourceExtra: Partial<SourceDef> = {}) {
  feed.stream = issues(syncMode)
  feed.messages = []
  feed.fail = false
  feed.hang = false
  feed.hanging = Promise.withResolvers<void>()
  const engine = await openTestEngine({ ...inProcess([connector]) })
  await workspaceOf(engine).saveSource({
    id: 'test',
    name: 'Test',
    connector: 'test',
    config: {},
    ...sourceExtra,
  })
  return engine
}

async function setDeletes(engine: Engine, deletes: DeleteHandling) {
  const saved = (await workspaceOf(engine).source('test'))!
  await workspaceOf(engine).saveSource({
    ...saved,
    streams: { ...saved.streams, issue: { ...saved.streams?.issue, deletes } },
  })
}

describe('overwrite and append modes with deletes: remove', () => {
  const two = [
    { repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] },
    { repository: 'acme/api', number: 2, title: 'Two', labels: ['docs'] },
  ]
  const raw = (...list: Record<string, unknown>[]): ReadMessage => ({ type: 'records', records: list })
  const item = (number: number, extra: Record<string, unknown> = {}, repository = 'acme/api') => ({
    repository,
    number,
    ...extra,
  })
  const childOf = (number: number, name: string) => ({
    issue_label: [{ issue_repository: 'acme/api', issue_number: number, name }],
  })

  test('a newly added CSV source gets deletes remove and lands without _deleted', async () => {
    const engine = await openTestEngine()
    const path = join(workspaceOf(engine).root, 'sales.csv')
    await writeFile(path, 'region,amount,created_at\nUS,100,2026-01-02\nEU,200,2026-01-01\n')
    const { result: created } = await engine.createSource(owner, {
      id: 'files',
      name: 'Files',
      connector: 'csv',
      config: { path },
    })
    expect(created.deletes).toBe('remove')
    expect((await engine.sync(owner, 'files')).status).toBe('succeeded')
    const cols = await duckdbOf(engine).rows<{ name: string }>(
      `select column_name as name from information_schema.columns
       where table_schema = 'files' and table_name = 'sales' order by ordinal_position`,
    )
    expect(cols.map((c) => c.name)).toEqual(['region', 'amount', 'created_at', '_sync_errors', '_synced_at'])
    expect(
      await duckdbOf(engine).rows<{ region: string; amount: number }>(
        `select region, amount::int as amount from files.sales`,
      ),
    ).toEqual([
      { region: 'EU', amount: 200 },
      { region: 'US', amount: 100 },
    ])
  })

  test('keyless and keyed overwrite streams with deletes remove omit _deleted and exclude tombstones and their children', async () => {
    const keyless = await openSource('snapshot', { deletes: 'remove' })
    feed.stream = issues('snapshot', [])
    await sync(
      keyless,
      raw(item(1, { title: 'One' }), item(2, { title: 'Gone', _deleted: true }), item(3, { title: 'Three' })),
    )
    expect(await columnsOf(keyless, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(keyless)).toEqual(['acme/api#1 One', 'acme/api#3 Three'])

    const keyed = await openSource('snapshot', {
      deletes: 'remove',
      streams: { issue: { mode: 'overwrite' } },
    })
    await sync(
      keyed,
      raw(
        item(1, { title: 'One', labels: [{ name: 'bug' }] }),
        item(1, { _deleted: true }),
        item(2, { _deleted: true }),
        item(2, { title: 'Revived', labels: [{ name: 'ok' }] }),
        item(3, { title: 'Three', labels: [{ name: 'ui' }] }),
      ),
    )
    expect(await columnsOf(keyed, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(keyed)).toEqual(['acme/api#2 Revived', 'acme/api#3 Three'])
    expect(await labelRows(keyed)).toEqual(['acme/api#2 ok', 'acme/api#3 ui'])
  })

  test('append streams with deletes remove omit _deleted, exclude tombstones and child rows, and keep append_history with _deleted', async () => {
    const engine = await openSource('incremental', {
      deletes: 'remove',
      streams: { issue: { mode: 'append' } },
    })
    feed.stream = { ...issues('incremental'), cursorField: 'number' }
    await sync(
      engine,
      raw(
        item(1, { title: 'One', _deleted: true, labels: [{ name: 'ghost' }] }),
        item(1, { title: 'One', labels: [{ name: 'bug' }] }),
        item(2, { title: 'Gone', _deleted: true, labels: [{ name: 'drop' }] }),
      ),
    )
    expect(await columnsOf(engine, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#1 One'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 bug'])

    const history = await openSource('incremental', {
      deletes: 'remove',
      streams: { issue: { mode: 'append_history' } },
    })
    await sync(history, records(two))
    expect(await columnsOf(history, 'issue')).toContain('_deleted')
  })

  test('legacy overwrite and append sources without deletes still keep _deleted', async () => {
    const overwrite = await openSource('snapshot', { streams: { issue: { mode: 'overwrite' } } })
    await sync(overwrite, records(two))
    expect(await columnsOf(overwrite, 'issue')).toContain('_deleted')
    expect(await issueRows(overwrite)).toEqual(['acme/api#1 One', 'acme/api#2 Two'])

    const append = await openSource('incremental', { streams: { issue: { mode: 'append' } } })
    await sync(append, records(two))
    expect(await columnsOf(append, 'issue')).toContain('_deleted')
    expect(await issueRows(append)).toEqual(['acme/api#1 One', 'acme/api#2 Two'])
  })

  test('transitioning existing overwrite and append tables between mark and remove migrates _deleted and soft-deleted rows cleanly', async () => {
    const overwrite = await openSource('snapshot', { streams: { issue: { mode: 'overwrite' } } })
    await sync(
      overwrite,
      raw(
        item(1, { title: 'Api', labels: [{ name: 'bug' }] }),
        item(2, { title: 'WebLive', labels: [{ name: 'ui' }] }, 'acme/web'),
        item(3, { title: 'WebDead', _deleted: true }, 'acme/web'),
      ),
    )
    expect(await columnsOf(overwrite, 'issue')).toContain('_deleted')

    await setDeletes(overwrite, 'remove')
    const switched = await sync(
      overwrite,
      records([{ repository: 'acme/api', number: 1, title: 'Api', labels: ['bug'] }]),
      { type: 'skipped', partition: { repository: 'acme/web' } },
    )
    expect(switched.status).toBe('succeeded')
    expect(await columnsOf(overwrite, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(overwrite)).toEqual(['acme/api#1 Api', 'acme/web#2 WebLive'])
    expect(await labelRows(overwrite)).toEqual(['acme/api#1 bug', 'acme/web#2 ui'])

    await setDeletes(overwrite, 'mark')
    expect(
      (await sync(overwrite, records([{ repository: 'acme/api', number: 1, title: 'Api' }]))).status,
    ).toBe('succeeded')
    expect(await columnsOf(overwrite, 'issue')).toContain('_deleted')
    expect(await issueRows(overwrite)).toEqual(['acme/api#1 Api'])

    const append = await openSource('incremental', { streams: { issue: { mode: 'append' } } })
    await sync(append, raw(item(1, { title: 'Live', labels: [{ name: 'bug' }] })))
    await sync(append, raw(item(1, { title: 'Dead', _deleted: true })))
    expect(await issueRows(append)).toEqual(['acme/api#1 Live', 'acme/api#1 Dead (deleted)'])

    await setDeletes(append, 'remove')
    expect(
      (await sync(append, records([{ repository: 'acme/api', number: 2, title: 'Two', labels: ['ok'] }])))
        .status,
    ).toBe('succeeded')
    expect(await columnsOf(append, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(append)).toEqual(['acme/api#1 Live', 'acme/api#2 Two'])
    expect(await labelRows(append)).toEqual(['acme/api#1 bug', 'acme/api#2 ok'])

    await setDeletes(append, 'mark')
    expect((await sync(append, records([]))).status).toBe('succeeded')
    expect(await columnsOf(append, 'issue')).toContain('_deleted')
    expect(await issueRows(append)).toEqual(['acme/api#1 Live', 'acme/api#2 Two'])
  })

  test('direct writer tombstones with child rows are excluded across multi-part overwrite and append with deletes remove', async () => {
    const engine = await openTestEngine()
    const destination = new DuckDBDestination(duckdbOf(engine), { rowsPerPart: 1 })
    const layout = normalizeStream(issues('incremental'))
    const base = {
      namespace: 'test',
      deletes: 'remove',
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
    } as const

    const overwrite = await destination.openStream(layout, { ...base, mode: 'overwrite', fullRead: true })
    await overwrite.write(
      [item(1, { title: 'One' }), item(1, { _deleted: true }), item(2, { title: 'Two' })],
      [childOf(1, 'bug'), childOf(1, 'ghost'), childOf(2, 'ok')],
    )
    await overwrite.complete()
    expect(await columnsOf(engine, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#2 Two'])
    expect(await labelRows(engine)).toEqual(['acme/api#2 ok'])

    const append = await destination.openStream(layout, { ...base, mode: 'append', fullRead: false })
    await append.write(
      [item(3, { title: 'Ghost', _deleted: true }), item(4, { title: 'Four' })],
      [childOf(3, 'drop'), childOf(4, 'keep')],
    )
    await append.commit()
    await append.complete()
    expect(await columnsOf(engine, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#4 Four'])
    expect(await labelRows(engine)).toEqual(['acme/api#4 keep'])
  })

  test('migrating append mode from mark to remove preserves live child rows when a live parent and tombstone shared _synced_at', async () => {
    const engine = await openTestEngine()
    let now = Date.UTC(2026, 0, 1, 0, 0, 0)
    const destination = new DuckDBDestination(duckdbOf(engine), {}, () => new Date(now))
    const layout = normalizeStream(issues('incremental'))
    const base = {
      namespace: 'test',
      mode: 'append',
      fullRead: false,
      onShapeChange: 'keep-the-table',
      scheduledSnapshots: { everyDays: 'never', readBy: 'the runtime' },
    } as const

    const mark = await destination.openStream(layout, { ...base, deletes: 'mark' })
    await mark.write(
      [item(1, { title: 'Live' }), item(1, { title: 'Dead', _deleted: true })],
      [childOf(1, 'keep')],
    )
    await mark.commit()
    now += 1_000
    await mark.write([item(1, { title: 'LaterDead', _deleted: true })], [childOf(1, 'drop')])
    await mark.commit()
    await mark.complete()

    const remove = await destination.openStream(layout, { ...base, deletes: 'remove' })
    await remove.complete()
    expect(await columnsOf(engine, 'issue')).not.toContain('_deleted')
    expect(await liveIssueRows(engine)).toEqual(['acme/api#1 Live'])
    expect(await labelRows(engine)).toEqual(['acme/api#1 keep'])
  })
})
