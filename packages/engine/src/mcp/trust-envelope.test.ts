import { afterEach, describe, expect, setSystemTime, spyOn, test } from 'bun:test'
import type { ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { SCHEDULER } from '../db/meta/index.ts'
import type { Engine } from '../engine.ts'
import { feed, openWith, sync } from '../sync/landing-fixtures.ts'
import {
  cleanup,
  duckdbOf,
  holdOut,
  metaOf,
  owner,
  serveTestEngine,
  streamRecordsOf,
  workspaceOf,
} from '../testing/harness.ts'
import { jsonOutputOf, localAccessToken, mcpClient } from './mcp-fixtures.ts'
import { trustOf } from './trust-envelope.ts'

afterEach(cleanup)

const issueStream: StreamSchema = {
  name: 'issue',
  primaryKey: ['number'],
  columns: { number: 'BIGINT', repository: 'VARCHAR', title: 'BIGINT', points: 'BIGINT' },
  syncMode: 'incremental',
}

interface Row {
  title?: unknown
  points?: unknown
}

const issues = (...rows: Row[]): ReadMessage => ({
  type: 'records',
  records: rows.map((row, index) => ({ number: index + 1, repository: 'acme/api', ...row })),
})

interface TrustRead {
  trust: { timezone: string; asOf: string | null; warnings?: Record<string, unknown>[] }
}

const TITLE_SUM = 'select sum(title) as value from models.issue_titles'

async function issueWorkspace(...rows: Row[]) {
  const engine = await openWith(issueStream)
  const workspace = workspaceOf(engine)
  await writeFile(
    join(workspace.root, 'models', 'issue_base.sql'),
    'select number, repository, title, points from test.issue',
  )
  await writeFile(
    join(workspace.root, 'models', 'issue_titles.sql'),
    'select number, repository, title from models.issue_base',
  )
  await workspace.saveDashboard({
    id: 'issues',
    title: 'Issues',
    blocks: [
      { id: 'title_sum', title: 'Title sum', type: 'kpi', sql: TITLE_SUM },
      {
        id: 'issue_count',
        title: 'Issues',
        type: 'kpi',
        sql: 'select count(*) as value from models.issue_titles',
      },
    ],
  })
  const outcome = await sync(engine, issues(...rows))
  expect(outcome.status).toBe('succeeded')
  const { token } = await localAccessToken(engine)
  const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)
  const runQuery = async (sql: string) =>
    (jsonOutputOf(await client.callTool({ name: 'run_query', arguments: { sql } })) as TrustRead).trust
  const queryWidget = async (widgetId: string) =>
    (
      jsonOutputOf(
        await client.callTool({ name: 'query_widget', arguments: { dashboardId: 'issues', widgetId } }),
      ) as TrustRead
    ).trust
  return { engine, runQuery, queryWidget }
}

function lastSucceededAt(engine: Engine) {
  const [record] = streamRecordsOf(engine).of('test')
  return record?.lastSucceededAt ?? null
}

describe('the trust envelope of run_query and query_widget', () => {
  test('names the timezone and asOf with no warnings key when everything upstream is healthy, even with misfits in a column the result does not read', async () => {
    const { engine, runQuery, queryWidget } = await issueWorkspace({ title: 1, points: 'lots' }, { title: 2 })
    const asOf = lastSucceededAt(engine)
    expect(asOf).not.toBeNull()

    for (const trust of [
      await runQuery('select number, title from test.issue'),
      await runQuery('select * exclude (points) from models.issue_base'),
      await runQuery('select count(*) as n from test.issue'),
      await queryWidget('title_sum'),
      await queryWidget('issue_count'),
    ]) {
      expect(trust).toEqual({ timezone: 'UTC', asOf })
    }
    expect(await runQuery('select 1 as one')).toEqual({ timezone: 'UTC', asOf: null })
  })

  test('warns of misfits in exactly the columns that feed the result, through models, and lists every misfit column when it cannot trace them', async () => {
    const { runQuery, queryWidget } = await issueWorkspace({ title: 'one', points: 'lots' }, { title: 2 })
    const titleOnly = {
      kind: 'misfits',
      table: 'test.issue',
      columns: { title: 1 },
      traced: true,
      message: expect.stringContaining('title (1 rows)'),
    }

    expect((await runQuery('select sum(title) as total from test.issue')).warnings).toEqual([titleOnly])
    expect((await runQuery('select number from test.issue where title > 0')).warnings).toEqual([titleOnly])
    expect((await queryWidget('title_sum')).warnings).toEqual([titleOnly])
    expect((await queryWidget('issue_count')).warnings).toBeUndefined()
    expect((await runQuery('select * from models.issue_titles')).warnings).toEqual([titleOnly])

    for (const sql of [
      'select sum(x) as total from test.issue, unnest([title]) t(x)',
      'select sum(t.x) as total from test.issue d, unnest([d.title]) t(x)',
      'select list_transform([title], lambda v: v + 1) as titles from test.issue',
    ]) {
      expect({ sql, warnings: (await runQuery(sql)).warnings }).toEqual({ sql, warnings: [titleOnly] })
    }

    for (const sql of [
      "select columns(lambda c: c like 'ti%') from test.issue",
      "select sum(a) as total from (select unnest({'a': title, 'b': points}) from test.issue)",
    ]) {
      expect({ sql, warnings: (await runQuery(sql)).warnings }).toEqual({
        sql,
        warnings: [
          {
            kind: 'misfits',
            table: 'test.issue',
            columns: { title: 1, points: 1 },
            traced: false,
            message: expect.stringContaining('could not all be traced'),
          },
        ],
      })
    }
  })

  test('traces an unqualified bookkeeping column such as _deleted in a query over two tables', async () => {
    const { runQuery } = await issueWorkspace({ title: 'one', points: 'lots' }, { title: 2 })
    const sql =
      'select sum(i.title) as total from test.issue i join models.issue_base b on i.number = b.number where not _deleted'

    expect((await runQuery(sql)).warnings).toEqual([
      {
        kind: 'misfits',
        table: 'test.issue',
        columns: { title: 1 },
        traced: true,
        message: expect.stringContaining('title (1 rows)'),
      },
    ])
  })

  test('warns when an upstream model failed its last build and serves its previous table, two models down', async () => {
    const { engine, runQuery, queryWidget } = await issueWorkspace({ title: 1 })
    const changedAt = metaOf(engine)
      .tables.tables()
      .find((table) => table.name === 'models.issue_base')?.changedAt
    expect(changedAt).toBeDefined()
    await writeFile(join(workspaceOf(engine).root, 'models', 'issue_base.sql'), 'select nope from test.issue')
    await engine.refresh()

    const expected = {
      kind: 'model',
      model: 'issue_base',
      failedAt: expect.any(String),
      servesTableChangedAt: changedAt,
      error: expect.stringContaining('nope'),
      message: expect.stringContaining(`still serves its previous table, last changed ${changedAt}`),
    }
    expect((await runQuery('select count(*) as n from models.issue_titles')).warnings).toEqual([expected])
    expect((await queryWidget('issue_count')).warnings).toEqual([expected])
    expect((await runQuery('select count(*) as n from test.issue')).warnings).toBeUndefined()
  })

  test('warns when an upstream stream is behind, with its last success, schedule and error', async () => {
    const { engine, runQuery, queryWidget } = await issueWorkspace({ title: 1 })
    const asOf = lastSucceededAt(engine)
    await workspaceOf(engine).saveSource({
      id: 'test',
      name: 'Test',
      connector: 'test',
      config: {},
      schedule: { everyMinutes: 15 },
    })
    feed.fail = true
    expect((await sync(engine)).status).toBe('failed')

    const behind = {
      kind: 'stream',
      source: 'test',
      stream: 'issue',
      health: 'behind',
      lastSucceededAt: asOf,
      schedule: 'every 15 minutes',
      error: expect.stringContaining('connection reset'),
      message: expect.stringContaining(
        `is behind: its syncs have failed since its last success; last synced successfully ${asOf}, scheduled every 15 minutes. Error:`,
      ),
    }
    expect(await runQuery('select count(*) as n from test.issue')).toEqual({
      timezone: 'UTC',
      asOf,
      warnings: [behind],
    })
    expect((await queryWidget('issue_count')).warnings).toEqual([behind])
  })

  test('says a stream behind because its source needs signing in again', async () => {
    const { engine, runQuery } = await issueWorkspace({ title: 1 })
    const { syncRuns } = metaOf(engine)
    const error = 'HTTP 401: the token has expired'
    syncRuns.startRun('signed-out', 'test', SCHEDULER)
    syncRuns.finishRun('signed-out', 'test', {
      status: 'failed',
      error,
      failure: 'sign_in',
      records: 0,
      changedTables: [],
      warnings: null,
      notes: null,
      streams: [
        { stream: 'issue', status: 'failed', error, failure: 'sign_in', records: 0, pages: 0, seconds: 0 },
      ],
      changeNotes: null,
      syncedWith: null,
      peakMemoryBytes: null,
    })

    expect((await runQuery('select count(*) as n from test.issue')).warnings).toEqual([
      expect.objectContaining({
        kind: 'stream',
        failure: 'sign_in',
        error,
        message: expect.stringContaining('(the source needs signing in again)'),
      }),
    ])
  })

  test('warns when an upstream stream needs you, is off, or is new', async () => {
    const { engine, runQuery } = await issueWorkspace({ title: 1 })
    const health = async () => (await runQuery('select count(*) as n from models.issue_titles')).warnings

    await holdOut(engine, 'test', 'issue')
    expect(await health()).toEqual([
      expect.objectContaining({
        kind: 'stream',
        health: 'needs_you',
        failure: 'repair',
        message: expect.stringContaining('the stream needs repair'),
      }),
    ])

    streamRecordsOf(engine).removed(['test'], 'issue')
    expect(await health()).toEqual([
      expect.objectContaining({
        kind: 'stream',
        health: 'new',
        lastSucceededAt: null,
        message: expect.stringContaining('never synced successfully'),
      }),
    ])

    await workspaceOf(engine).saveSource({
      id: 'test',
      name: 'Test',
      connector: 'test',
      config: {},
      streams: { issue: { enabled: false } },
    })
    expect(await health()).toEqual([expect.objectContaining({ kind: 'stream', health: 'off' })])
  })

  test('warns while an upstream source is syncing', async () => {
    const { engine, runQuery } = await issueWorkspace({ title: 1 })
    feed.hang = true
    const syncing = sync(engine)
    await feed.hanging.promise

    expect((await runQuery('select count(*) as n from test.issue')).warnings).toEqual([
      {
        kind: 'syncing',
        source: 'test',
        since: expect.any(String),
        message: expect.stringContaining('Source test is syncing now'),
      },
    ])
    await engine.stopSync(owner, 'test')
    await syncing
  })

  test('warns when a fresh stream is overdue past its schedule', async () => {
    const { engine, runQuery } = await issueWorkspace({ title: 1 })
    const asOf = lastSucceededAt(engine)!
    await workspaceOf(engine).saveSource({
      id: 'test',
      name: 'Test',
      connector: 'test',
      config: {},
      schedule: { everyMinutes: 15 },
    })
    expect((await runQuery('select count(*) as n from test.issue')).warnings).toBeUndefined()

    setSystemTime(new Date(Date.parse(asOf) + 31 * 60_000))
    expect((await runQuery('select count(*) as n from test.issue')).warnings).toEqual([
      {
        kind: 'overdue',
        source: 'test',
        stream: 'issue',
        lastSucceededAt: asOf,
        schedule: 'every 15 minutes',
        schedulePaused: false,
        message: expect.stringContaining('is overdue'),
      },
    ])
  })
})

describe('what the trust envelope costs', () => {
  test('reads no DuckDB once the lineage of the workspace is known, for a query and for a widget', async () => {
    const { engine, runQuery, queryWidget } = await issueWorkspace({ title: 'one' })
    await runQuery(TITLE_SUM)
    await queryWidget('title_sum')
    const signal = new AbortController().signal
    const { reads } = await engine.readOnlyQuery(owner, TITLE_SUM, { maxRows: 1, signal })
    const db = duckdbOf(engine)
    const spies = (['rows', 'select', 'tables', 'parseSqlAst'] as const).map((method) => spyOn(db, method))
    try {
      const query = await trustOf(engine, owner, await engine.queryUpstream(owner, reads), new Date())
      const widget = await engine.widgetUpstream(owner, 'issues', 'title_sum', ['models.issue_titles'])
      expect(query.warnings).toHaveLength(1)
      expect((await trustOf(engine, owner, widget, new Date())).warnings).toHaveLength(1)
      expect(spies.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0, 0])
    } finally {
      spies.forEach((spy) => spy.mockRestore())
    }
  })
})
