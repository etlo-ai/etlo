import { afterEach, describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import { compileFilters } from '../dashboards/filters.ts'
import { QueryRefused } from '../query/read-only-select.ts'
import {
  cleanup,
  demoEngine,
  duckdbOf,
  onceForAllTests,
  openTestEngine,
  owner,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine())

const TODAY = parseDay('2026-10-22')!

describe('DuckDB has no file, network or extension access', () => {
  const probes = [
    `select * from read_csv('/etc/passwd')`,
    `select * from read_text('/etc/hosts')`,
    `select * from glob('/etc/*')`,
    `select * from read_csv('https://example.com/data.csv')`,
  ]

  const asTheAppDoes = onceForAllTests(() => openTestEngine({ duckdb: { checkExtensionSignatures: true } }))

  test('from ad-hoc queries and the SQL editor', async () => {
    const engine = await asTheAppDoes()
    for (const sql of probes) {
      await expect(duckdbOf(engine).select(sql, 10)).rejects.toThrow('disabled by configuration')
      await expect(engine.query(owner, sql)).rejects.toBeInstanceOf(QueryRefused)
      await expect(engine.runSql(owner, sql)).rejects.toBeInstanceOf(QueryRefused)
    }
  })

  test('from models and dashboards', async () => {
    const engine = await asTheAppDoes()
    await expect(engine.saveModel(owner, 'leak', probes[1]!)).rejects.toThrow('disabled by configuration')
    const saved = await engine.saveDashboard(owner, {
      id: 'leak',
      title: 'Leak',
      blocks: [{ id: 'file', title: 'File', type: 'table', sql: probes[0]! }],
    })
    expect(saved.result.saved).toBe(false)
  })

  test('and the settings are locked', async () => {
    const engine = await asTheAppDoes()
    const settings = await duckdbOf(engine).select(
      `select current_setting('TimeZone') as tz, current_setting('enable_external_access') as external,
              current_setting('autoload_known_extensions') as autoload, current_setting('lock_configuration') as locked,
              current_setting('allow_unsigned_extensions') as unsigned`,
      1,
    )
    expect(settings.rows[0]).toEqual({
      tz: 'UTC',
      external: false,
      autoload: false,
      locked: true,
      unsigned: false,
    })
  })
})

describe('Engine.query and Engine.runSql refuse internal schemas, checkpoints, dynamic SQL and engine state', () => {
  const refusedProbes = [
    'select * from _sync.stream_state',
    'select * from _SYNC.stream_state',
    'select * from wh._sync.stream_state',
    'select * from _sync_stage.batch',
    'select * from information_schema.tables',
    'select * from checkpoint()',
    "select * from query('select * from demo.deal')",
    "select * from query_table('demo.deal')",
    'select * from duckdb_databases()',
    'select * from duckdb_settings()',
    'select * from pragma_database_list',
    "select current_setting('temp_directory') as temp_dir",
    "select write_log('test')",
    'select duckdb_version() as v',
    'select pragma_version() as v',
  ]

  test('for both viewers and owners', async () => {
    const engine = await demoEngine()
    for (const actor of [viewer, owner]) {
      for (const sql of refusedProbes) {
        await expect(engine.query(actor, sql), `${actor.role} query: ${sql}`).rejects.toBeInstanceOf(
          QueryRefused,
        )
        await expect(engine.runSql(actor, sql), `${actor.role} runSql: ${sql}`).rejects.toBeInstanceOf(
          QueryRefused,
        )
      }
      expect((await engine.query(actor, 'select count(*) as n from demo.deal')).rows[0]!.n).toBeGreaterThan(0)
      expect((await engine.runSql(actor, 'select id from demo.deal limit 2')).rows).toHaveLength(2)
    }
  })
})

describe('a grain value never reaches SQL text', () => {
  const grainFilter = { id: 'grain', label: 'Grain', type: 'grain' as const, default: 'week' }
  const bucketed = {
    id: 'bucketed',
    title: 'Bucketed',
    type: 'bar' as const,
    x: 'bucket',
    y: 'n',
    sql: "select {{grain: ts}} as bucket, count(*) as n from (select timestamp '2026-03-16' as ts) group by 1",
  }
  const probes = ["week') or (1=1", 'week; drop table x', "week'||'", 'WEEK', 'hour', '']

  test('a value outside the five grains is refused by name, from the view and from View SQL', async () => {
    const engine = await openTestEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'q',
      title: 'Q',
      filters: [grainFilter],
      blocks: [bucketed],
    })
    expect(saved.result.saved).toBe(true)
    for (const grain of probes) {
      if (grain === '') continue
      const refused = await engine.dashboard(owner, 'q', { grain })
      expect(refused.filterProblems.grain).toContain('Filter "grain"')
      expect(refused.widgets[0]).toMatchObject({
        result: null,
        error: expect.stringContaining('Filter "grain"'),
      })
      await expect(engine.widgetSql(owner, 'q', 'bucketed', { grain })).rejects.toThrow('Filter "grain"')
    }
    const view = await engine.dashboard(owner, 'q', { grain: '' })
    expect(view.widgets[0]!.grain).toBe('week')
  })

  test('a valid grain is bound as a parameter and inlined only as a literal', async () => {
    const engine = await openTestEngine()
    await engine.saveDashboard(owner, { id: 'q', title: 'Q', filters: [grainFilter], blocks: [bucketed] })
    const compiled = compileFilters(bucketed.sql, [grainFilter], { grain: 'quarter' }, TODAY)
    expect(compiled.sql).toContain('date_trunc($p1, local_time(ts))')
    expect(compiled.sql).not.toContain('quarter')
    expect(compiled.params).toEqual({ p1: 'quarter' })
    const { sql } = await engine.widgetSql(owner, 'q', 'bucketed', { grain: 'quarter' })
    expect(sql).toContain("date_trunc('quarter', local_time(ts))")
  })

  test('auto binds the grain it resolved to; the word auto never reaches the SQL', async () => {
    const engine = await openTestEngine()
    const period = { id: 'period', label: 'Period', type: 'date_range' as const, default: 'last_7_days' }
    const auto = { ...grainFilter, default: 'auto' }
    await engine.saveDashboard(owner, { id: 'q', title: 'Q', filters: [period, auto], blocks: [bucketed] })
    const compiled = compileFilters(bucketed.sql, [period, auto], { period: 'last_12_months' }, TODAY)
    expect(compiled.sql).toContain('date_trunc($p1, local_time(ts))')
    expect(compiled.params).toEqual({ p1: 'month' })
    const { sql } = await engine.widgetSql(owner, 'q', 'bucketed', { grain: 'auto' })
    expect(sql).toContain("date_trunc('day', local_time(ts))")
    expect(sql).not.toContain('auto')
    const saved = await engine.saveDashboard(owner, {
      id: 'q',
      title: 'Q',
      filters: [period, { ...auto, follows: "period') or (1=1" }],
      blocks: [bucketed],
    })
    expect(saved.result).toEqual({
      saved: false,
      errors: [{ error: expect.stringContaining('there is no filter') }],
    })
  })

  test('the column of {{grain: col}} must be a plain identifier', async () => {
    const engine = await sharedEngine()
    for (const column of ['ts) or (1=1', 'ts; drop table x', 'f(ts)', "'ts'"]) {
      const saved = await engine.saveDashboard(owner, {
        id: 'q',
        title: 'Q',
        filters: [grainFilter],
        blocks: [{ ...bucketed, sql: `select {{grain: ${column}}} as bucket from (select 1 as ts)` }],
      })
      expect(saved.result).toEqual({
        saved: false,
        errors: [{ widget: 'bucketed', error: expect.stringContaining('Invalid column') }],
      })
    }
  })
})

describe('comparison placeholders', () => {
  const period = { id: 'period', label: 'Period', type: 'date_range' as const, default: 'last_30_days' }
  const kinds = [
    'previous) or (1=1',
    "year_ago'; drop table models.deals; --",
    'PREVIOUS',
    '',
    'previous.year_ago',
  ]

  test('an unknown kind never reaches the SQL text', () => {
    for (const kind of kinds) {
      expect(() =>
        compileFilters(`select 1 where {{period.${kind}: closed_at}}`, [period], {}, TODAY),
      ).toThrow(/Unknown comparison|Invalid placeholder|Invalid column/)
    }
    const compiled = compileFilters('select 1 where {{period.year_ago: closed_at}}', [period], {}, TODAY)
    expect(compiled.sql).toBe(
      'select 1 where (closed_at >= local_day_start(closed_at, $p1) AND closed_at < local_day_start(closed_at, $p2))',
    )
    expect(compiled.sql).not.toContain('year_ago')
  })

  test('and a dashboard using one is refused with the message', async () => {
    const engine = await sharedEngine()
    for (const kind of kinds) {
      const saved = await engine.saveDashboard(owner, {
        id: 'cmp',
        title: 'Comparison',
        filters: [period],
        blocks: [
          {
            id: 'k',
            title: 'K',
            type: 'kpi',
            sql: `select count(*) filter (where {{period.${kind}: at}}) as value from (select now() as at)`,
          },
        ],
      })
      expect(saved.result.saved).toBe(false)
    }
  })
})

describe('query timeout', () => {
  const slow = 'select count(*) as n from range(1000000000000)'

  test('stops ad-hoc and interactive reads, and the engine keeps working', async () => {
    const engine = await openTestEngine({ duckdb: { queryTimeoutMs: 200 } })
    await expect(engine.query(owner, slow)).rejects.toThrow('Query stopped after 0.2s')
    await expect(engine.runSql(owner, slow)).rejects.toThrow('Query stopped after 0.2s')
    expect((await engine.query(owner, 'select 1 as one')).rows).toEqual([{ one: 1 }])
  })

  test('stops a runaway model build', async () => {
    const engine = await openTestEngine({ duckdb: { modelTimeoutMs: 200 } })
    await expect(engine.saveModel(owner, 'runaway', slow)).rejects.toThrow('Query stopped after 0.2s')
    expect((await workspaceOf(engine).models()).map((m) => m.name)).not.toContain('runaway')
  })
})
