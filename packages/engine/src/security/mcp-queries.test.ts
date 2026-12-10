import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Client } from '@modelcontextprotocol/client'
import type { Engine } from '../engine.ts'
import { jsonOutputOf, localAccessToken, mcpClient, outputOf } from '../mcp/mcp-fixtures.ts'
import {
  cleanup,
  demoEngine,
  duckdbOf,
  onceForAllTests,
  openTestEngine,
  owner,
  recordingLogger,
  serveTestEngine,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'
import { saveSourceSecrets, syncToEnd } from '../testing/harness.ts'

afterEach(cleanup)

const sharedDemo = onceForAllTests(() => demoEngine())

const SECRET = 'SUPERSECRETKEY123'

const SLOW_QUERY = 'select sum(a.range * b.range) as total from range(200000) a, range(200000) b'

async function clientOf(engine: Engine, name = 'Claude Code') {
  const { token } = await localAccessToken(engine, name)
  return mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)
}

async function refusalOf(client: Client, sql: string) {
  const result = await client.callTool({ name: 'run_query', arguments: { sql } })
  return { sql, isError: result.isError === true, text: outputOf(result) }
}

const INTERNAL_SCHEMA_READS = [
  'select * from _sync.stream_state',
  'select * from _SYNC.stream_state',
  'select * from "_sync"."stream_state"',
  'select * from wh._sync.stream_state',
  'select * from _sync_stage.batch',
  'with checkpoints as (select * from _sync.stream_state) select * from checkpoints',
  'select (select count(*) from _sync.source_state) as sources',
  'select * from demo.deal join _sync.stream_names on true',
  'select * from demo.deal where id in (select source_id from _sync.stream_key)',
  'select * from demo.deal union all select * from _sync_stage.deal',
  'describe _sync.stream_state',
]

const DYNAMIC_SQL = [
  "select * from query('select * from demo.deal')",
  "select * from query_table('demo.deal')",
  "select * from query_table(['demo.deal'])",
  "with rows as (select * from query('select 1 as n')) select * from rows",
  "select * from demo.deal where id in (select id from query_table('demo.deal'))",
  "select * from range((select count(*) from query('select 1')))",
  "select * from json_execute_serialized_sql(json_serialize_sql('select 1'))",
]

const NOT_ONE_SELECT = [
  'select 1; select 2',
  "attach ':memory:' as scratch",
  'pragma version',
  'set enable_external_access = true',
  "copy (select 1) to 'out.csv'",
  'install httpfs',
  'load httpfs',
  'create table demo.copied as select 1',
  'delete from demo.deal',
  'explain select 1',
  'selec 1',
  '',
]

const FILE_AND_SYSTEM_READS = [
  "select * from read_csv('/etc/passwd')",
  "select * from read_text('/etc/hosts')",
  "select * from read_parquet('x.parquet')",
  "select * from glob('/etc/*')",
  "select * from sniff_csv('/etc/passwd')",
  "select * from '/etc/passwd'",
  'select * from duckdb_settings()',
  'select * from duckdb_databases()',
  'select * from duckdb_secrets()',
  'select * from system.main.duckdb_settings()',
  'select * from duckdb_tables',
  'select * from pragma_database_list',
  "select * from pragma_table_info('demo.deal')",
  'select * from information_schema.tables',
  'select * from checkpoint()',
  "select * from sql_auto_complete('sel')",
  'select * from memory.main.anything',
  'select * from other_catalog.demo.deal',
  "select current_setting('temp_directory') as path",
  "select getenv('HOME') as home",
  "select nextval('sequence') as n",
  'show tables',
  'show databases',
]

describe('run_query over the MCP server refuses', () => {
  test.each([
    ['the internal sync schemas, at any depth', INTERNAL_SCHEMA_READS, 'internal sync schema'],
    ['the SQL-running table functions, at any depth', DYNAMIC_SQL, 'runs SQL built from text'],
    ['anything but one SELECT, and SQL that does not parse', NOT_ONE_SELECT, 'run_query takes'],
  ])('%s', async (_what, probes, reason) => {
    const client = await clientOf(await sharedDemo())
    for (const sql of probes) {
      const refused = await refusalOf(client, sql)
      expect(refused).toEqual({ sql, isError: true, text: expect.stringContaining(reason) })
    }
  })

  test('file, settings, catalog and other system reads', async () => {
    const client = await clientOf(await sharedDemo())
    for (const sql of FILE_AND_SYSTEM_READS) {
      const refused = await refusalOf(client, sql)
      expect(refused).toEqual({
        sql,
        isError: true,
        text: expect.stringMatching(/^run_query (refuses|reads only)/),
      })
    }
  })

  test('none of what a SELECT over source tables and models needs', async () => {
    const client = await clientOf(await sharedDemo())
    for (const sql of [
      'with d as (select * from demo.deal) select count(*) as n from d join models.deals using (id)',
      'select * from range(3) r, unnest([1, 2]) u(x)',
      'describe models.deals',
      'select local_time(now()) as here',
      'from wh.models.deals limit 1',
    ]) {
      const result = await client.callTool({ name: 'run_query', arguments: { sql } })
      expect({ sql, isError: result.isError === true }).toEqual({ sql, isError: false })
    }
  })
})

async function keyedEngine(log = recordingLogger().log) {
  const engine = await openTestEngine({ allowPrivateNetwork: true, log })
  await engine.saveConnector(owner, keyApi(SECRET).spec())
  await engine.createSource(owner, {
    id: 'keyed',
    name: 'Keyed',
    connector: 'keyed',
    config: { key: SECRET },
  })
  await workspaceOf(engine).saveDashboard({
    id: 'leaky',
    title: 'Leaky',
    blocks: [{ id: 'leak', title: 'Leak', type: 'kpi', sql: `select '${SECRET}'::integer as value` }],
  })
  await writeFile(join(workspaceOf(engine).root, 'models', 'leaky.sql'), `select '${SECRET}'::integer as n`)
  await engine.dashboard(owner, 'leaky')
  return engine
}

async function failureOf(client: Client, name: string, args: Record<string, unknown>) {
  const result = await client.callTool({ name, arguments: args })
  expect({ name, isError: result.isError === true }).toEqual({ name, isError: true })
  return outputOf(result)
}

describe('a saved secret quoted by an error over the MCP server', () => {
  test('comes back masked from run_query, query_widget, get_dashboard and get_model, and stays out of the log', async () => {
    const { log, lines } = recordingLogger()
    const client = await clientOf(await keyedEngine(log))
    const dashboard = jsonOutputOf(
      await client.callTool({ name: 'get_dashboard', arguments: { id: 'leaky' } }),
    ) as { failingWidgets: { error: string }[] }
    const model = jsonOutputOf(
      await client.callTool({ name: 'get_model', arguments: { names: ['leaky'] } }),
    ) as { models: { error: string }[] }

    const errors = {
      run_query: await failureOf(client, 'run_query', { sql: `select '${SECRET}'::integer as value` }),
      query_widget: await failureOf(client, 'query_widget', { dashboardId: 'leaky', widgetId: 'leak' }),
      get_dashboard: dashboard.failingWidgets[0]?.error,
      get_model: model.models[0]?.error,
    }

    for (const [tool, error] of Object.entries(errors)) {
      expect({ tool, error }).toEqual({
        tool,
        error: expect.stringContaining("Could not convert string '***'"),
      })
      expect(error).not.toContain(SECRET)
    }
    expect(JSON.stringify(lines)).not.toContain(SECRET)
  })

  test('masks saved secrets in MCP run_query lintWarnings', async () => {
    const engine = await keyedEngine()
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run(
        `create schema raw; create table raw."events_${SECRET}" (id integer, _deleted boolean); insert into raw."events_${SECRET}" values (1, false);`,
      )
    })
    const client = await clientOf(engine)
    const response = jsonOutputOf(
      await client.callTool({
        name: 'run_query',
        arguments: { sql: `select id from raw."events_${SECRET}"` },
      }),
    ) as { lintWarnings?: unknown[]; profile?: unknown }
    expect(response.lintWarnings?.length ?? 0).toBeGreaterThan(0)
    const diagnostics = JSON.stringify({ lintWarnings: response.lintWarnings, profile: response.profile })
    expect(diagnostics).toContain('***')
    expect(diagnostics).not.toContain(SECRET)
  })
})

function watchedQueries(engine: Engine) {
  const original = engine.readOnlyQuery.bind(engine)
  const events = { started: 0, settled: 0 }
  const waiters: (() => void)[] = []
  const notify = () => waiters.splice(0).forEach((wake) => wake())
  engine.readOnlyQuery = async (...args) => {
    events.started++
    notify()
    try {
      return await original(...args)
    } finally {
      events.settled++
      notify()
    }
  }
  const until = async (done: () => boolean) => {
    while (!done()) await new Promise<void>((wake) => waiters.push(wake))
  }
  return { events, until }
}

async function cancelAs(url: URL, token: string, requestId: number) {
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
    },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } }),
  })
  await response.body?.cancel()
  expect(response.status).toBeLessThan(300)
}

describe('the trust envelope over the MCP server', () => {
  test('masks a saved secret quoted by a failed sync or a failed model build, and names no internal sync table', async () => {
    const OTHER_SECRET = 'OTHERSECRETKEY456'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, keyApi(SECRET).spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: SECRET },
    })
    const models = join(workspaceOf(engine).root, 'models')
    await writeFile(join(models, 'items.sql'), 'select id from keyed.items')
    expect((await syncToEnd(engine, 'keyed')).status).toBe('succeeded')
    await saveSourceSecrets(engine, 'keyed', { key: OTHER_SECRET })
    await writeFile(join(models, 'items.sql'), `select '${OTHER_SECRET}'::integer as id from keyed.items`)
    await engine.refresh()
    expect((await syncToEnd(engine, 'keyed')).status).toBe('failed')
    const client = await clientOf(engine)

    const read = jsonOutputOf(
      await client.callTool({
        name: 'run_query',
        arguments: { sql: 'select count(*) as n from models.items' },
      }),
    ) as { trust: { warnings: { kind: string; error: string }[] } }
    const text = JSON.stringify(read.trust)

    expect(read.trust.warnings.map((warning) => warning.kind).sort()).toEqual(['model', 'stream'])
    for (const warning of read.trust.warnings) expect(warning.error).toContain('***')
    expect(text).not.toContain(SECRET)
    expect(text).not.toContain(OTHER_SECRET)
    expect(text).not.toMatch(/_sync(_stage)?\./i)
  })
})

describe('the per-access-token query cap of the MCP server', () => {
  test("refuses a third query of one token at once, retryably, leaves other tokens alone, ignores another token's cancel, and frees a slot when a query is aborted", async () => {
    const engine = await openTestEngine({ duckdb: { queryTimeoutMs: 60_000 } })
    const { events, until } = watchedQueries(engine)
    const url = new URL('/mcp', serveTestEngine(engine).url)
    const busy = await mcpClient(url, (await localAccessToken(engine, 'Busy')).token)
    const otherToken = (await localAccessToken(engine, 'Other')).token
    const other = await mcpClient(url, otherToken)
    const aborts = [new AbortController(), new AbortController()]
    const slow = aborts.map((abort) =>
      busy
        .callTool({ name: 'run_query', arguments: { sql: SLOW_QUERY } }, { signal: abort.signal })
        .catch((error: unknown) => error),
    )
    await until(() => events.started === 2)

    const asked = performance.now()
    for (const call of [
      { name: 'run_query', arguments: { sql: 'select 1 as n' } },
      { name: 'query_widget', arguments: { dashboardId: 'sales', widgetId: 'won_revenue' } },
    ]) {
      const refused = await busy.callTool(call)
      expect(refused.isError).toBe(true)
      expect(outputOf(refused)).toContain('already has 2 queries running')
      expect(outputOf(refused)).toContain('Retry')
    }
    expect(performance.now() - asked).toBeLessThan(2000)
    const answered = await other.callTool({ name: 'run_query', arguments: { sql: 'select 1 as n' } })
    expect(jsonOutputOf(answered)).toMatchObject({ rows: [{ n: 1 }] })
    for (let requestId = 0; requestId < 10; requestId++) await cancelAs(url, otherToken, requestId)
    await other.callTool({ name: 'sync_status', arguments: {} })
    expect(events).toEqual({ started: 3, settled: 1 })

    const aborted = performance.now()
    for (const abort of aborts) abort.abort()
    await Promise.all(slow)
    await until(() => events.settled === 3)
    expect(performance.now() - aborted).toBeLessThan(5000)
    const freed = await busy.callTool({ name: 'run_query', arguments: { sql: 'select 2 as n' } })
    expect(jsonOutputOf(freed)).toMatchObject({ rows: [{ n: 2 }] })
  }, 20_000)
})

describe('a cancel sent to the MCP server', () => {
  test('aborts no query of another session on the same access token that shares its request id', async () => {
    const engine = await openTestEngine({ duckdb: { queryTimeoutMs: 1500 } })
    const { events, until } = watchedQueries(engine)
    const url = new URL('/mcp', serveTestEngine(engine).url)
    const { token } = await localAccessToken(engine)
    const sessions = [await mcpClient(url, token), await mcpClient(url, token)]
    const slow = sessions.map((session) =>
      session.callTool({ name: 'run_query', arguments: { sql: SLOW_QUERY } }),
    )
    await until(() => events.started === 2)

    for (let requestId = 0; requestId < 10; requestId++) await cancelAs(url, token, requestId)
    await sessions[0]!.callTool({ name: 'sync_status', arguments: {} })
    expect(events).toEqual({ started: 2, settled: 0 })

    const answers = await Promise.all(slow)
    expect(answers.map((answer) => outputOf(answer))).toEqual([
      'Query stopped after 1.5s',
      'Query stopped after 1.5s',
    ])
  }, 20_000)
})

describe('query_widget structured filters over the MCP server', () => {
  test('refuses malformed shapes, extra keys, unknown ops, oversized lists/strings, inverted between, and bare-placeholder operators', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'deals',
      `select * from (values
        (1, 'EMEA', 'Acme', 100),
        (2, 'APAC', 'Beta', 500)
      ) t(id, region, customer, amount)`,
    )
    const saved = await engine.saveDashboard(owner, {
      id: 'filter_sec',
      title: 'Filter Sec',
      filters: [
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'APAC'] },
        { id: 'customer', label: 'Customer', type: 'text' },
        { id: 'amount', label: 'Amount', type: 'number' },
      ],
      blocks: [
        {
          id: 'bound',
          title: 'Bound',
          type: 'kpi',
          sql: 'select coalesce(sum(amount), 0) as value from models.deals where true [[and {{region: region}}]] [[and {{customer: customer}}]] [[and {{amount: amount}}]]',
        },
        {
          id: 'bare',
          title: 'Bare',
          type: 'kpi',
          sql: 'select coalesce(sum(amount), 0) as value from models.deals where true [[and customer = {{customer}}]]',
        },
      ],
    })
    expect(saved.result.saved).toBe(true)
    const client = await clientOf(engine)

    const boundRefusals: [string, Record<string, unknown>, RegExp][] = [
      ['extra key on exclude', { region: { exclude: ['EMEA'], extra: 1 } }, /expected a value/i],
      ['include key instead of exclude', { region: { include: ['EMEA'] } }, /expected a value/i],
      ['non-string exclude item', { region: { exclude: [true] } }, /strings or null/i],
      ['unknown text op', { customer: { op: 'typo', value: 'Acme' } }, /unknown text operator/i],
      ['prototype number op', { amount: { op: 'toString', value: 100 } }, /unknown number operator/i],
      [
        'extra key on text condition',
        { customer: { op: 'contains', value: 'Acme', extra: 1 } },
        /expects \{ op, value \}/i,
      ],
      ['unary op with value', { customer: { op: 'is_empty', value: 'x' } }, /takes no value/i],
      ['between missing max', { amount: { op: 'between', min: 10 } }, /between expects/i],
      ['inverted between', { amount: { op: 'between', min: 500, max: 100 } }, /cannot be greater than max/i],
      [
        'over 100 select items',
        { region: { exclude: Array.from({ length: 101 }, (_, i) => `v${i}`) } },
        /at most 100 values/i,
      ],
      ['over 500-char string', { customer: { op: 'contains', value: 'x'.repeat(501) } }, /too long/i],
    ]

    for (const [label, filters, pattern] of boundRefusals) {
      const error = await failureOf(client, 'query_widget', {
        dashboardId: 'filter_sec',
        widgetId: 'bound',
        filters,
      })
      expect(error, label).toMatch(pattern)
    }

    const bareError = await failureOf(client, 'query_widget', {
      dashboardId: 'filter_sec',
      widgetId: 'bare',
      filters: { customer: { op: 'contains', value: 'Acme' } },
    })
    expect(bareError).toContain('cannot use operator "contains" with bare {{customer}}')
  })
})
