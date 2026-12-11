import { afterEach, describe, expect, test } from 'bun:test'
import { converse, scriptedModel, step, toolOutput, user } from '../agent/agent-fixtures.ts'
import { draftTools } from '../agent/editor-tools.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import { cleanup, demoEngine, duckdbOf, openTestEngine, owner } from '../testing/harness.ts'
import type { SqlLintWarning } from './sql-lint/index.ts'

afterEach(cleanup)

function codes(warnings: readonly SqlLintWarning[]) {
  return warnings.map((warning) => warning.code)
}

async function runTool<TInput, TResult>(
  toolDef: { execute?: (input: TInput, options: never) => PromiseLike<TResult> | TResult },
  input: TInput,
): Promise<TResult> {
  if (!toolDef.execute) throw new Error('Tool has no execute function')
  return await toolDef.execute(input, {} as never)
}

async function seedProject(languageModel?: () => Promise<ReturnType<typeof scriptedModel>['model']>) {
  const engine = await openTestEngine({
    blank: true,
    projectTimezone: 'America/New_York',
    ...(languageModel ? { languageModel } : {}),
  })
  await duckdbOf(engine).write(async (conn) => {
    await conn.run(`
      create schema raw;
      create table raw.events (
        id int,
        created_at timestamp,
        amount double,
        _deleted boolean
      );
      insert into raw.events
        select i, timestamp '2025-01-01 00:00:00' + interval (i) hour, i * 5.0, i % 10 = 0
        from range(1, 61) t(i);
    `)
  })
  return engine
}

describe('agent tool lintWarnings wiring', () => {
  test('save_model omits lintWarnings on clean SQL and returns advisory lintWarnings without blocking save', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: {
          name: 'clean_events',
          sql: 'select id, created_at, amount from raw.events where not _deleted',
          checks: [{ id: 'id_unique', kind: 'unique', columns: ['id'] }],
        },
      }),
      step({
        tool: 'save_model',
        input: {
          name: 'dirty_events',
          sql: "select date_trunc('day', created_at) as d, sum(amount) as total from raw.events group by 1",
        },
      }),
      step({ text: 'Done.' }),
    ])
    const engine = await seedProject(async () => model)
    await converse(engine, { messages: [user('Save two models')] })

    const clean = toolOutput(prompts[1], 'save_model').value as Record<string, unknown>
    expect(clean.table).toBe('models.clean_events')
    expect('lintWarnings' in clean).toBe(false)

    const warned = toolOutput(prompts[2], 'save_model').value as Record<string, unknown> & {
      lintWarnings?: SqlLintWarning[]
    }
    expect(warned.table).toBe('models.dirty_events')
    expect(warned.lintWarnings?.map((w) => w.code)).toEqual(
      expect.arrayContaining(['missing-deleted-filter', 'utc-timestamp-bucket']),
    )
    const savedModels = await engine.modelList(owner)
    expect(savedModels.some((m) => m.name === 'dirty_events')).toBe(true)
  })

  test('save_dashboard omits lintWarnings when clean or failed, and includes lintWarnings when saved with issues', async () => {
    const cleanDash: DashboardDef = {
      id: 'clean',
      title: 'Clean',
      blocks: [
        {
          id: 'total',
          title: 'Total',
          type: 'kpi',
          rows: 'select id, created_at, amount from models.events',
          sql: 'select sum(amount) as value from rows',
        },
      ],
    }
    const warnedDash: DashboardDef = {
      id: 'warned',
      title: 'Warned',
      blocks: [
        {
          id: 'recent',
          title: 'Recent',
          type: 'table',
          sql: 'select id, amount from models.events where created_at >= now() - interval 7 day',
        },
      ],
    }
    const failedDash: DashboardDef = {
      id: 'broken',
      title: 'Broken',
      blocks: [{ id: 'bad', title: 'Bad', type: 'table', sql: 'select nope from models.events' }],
    }

    const { model, prompts } = scriptedModel([
      step({ tool: 'save_dashboard', input: cleanDash }),
      step({ tool: 'save_dashboard', input: warnedDash }),
      step({ tool: 'save_dashboard', input: failedDash }),
      step({ text: 'Done.' }),
    ])
    const engine = await seedProject(async () => model)
    await engine.saveModel(
      owner,
      'events',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    await converse(engine, { messages: [user('Save dashboards')] })

    const cleanRes = toolOutput(prompts[1], 'save_dashboard').value as Record<string, unknown>
    expect(cleanRes.saved).toBe(true)
    expect('lintWarnings' in cleanRes).toBe(false)

    const warnedRes = toolOutput(prompts[2], 'save_dashboard').value as Record<string, unknown> & {
      lintWarnings?: SqlLintWarning[]
    }
    expect(warnedRes.saved).toBe(true)
    expect(warnedRes.lintWarnings?.map((w) => w.code)).toEqual(['unbounded-table'])
    const savedWarned = await engine.dashboardDefinition(owner, 'warned')
    expect(savedWarned?.blocks[0]).toMatchObject({ id: 'recent', clock: 'hour' })

    const failedRes = toolOutput(prompts[3], 'save_dashboard').value as Record<string, unknown>
    expect(failedRes.saved).toBe(false)
    expect('lintWarnings' in failedRes).toBe(false)
  })

  test('add_block and update_block attach lintWarnings only when applied to a widget with warnings', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    await engine.saveDashboard(owner, {
      id: 'board',
      title: 'Board',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'day' }],
      blocks: [
        { id: 'intro', title: 'Intro', type: 'kpi', sql: 'select count(*) as value from models.events' },
      ],
    })
    const tools = draftTools(engine, owner, { dashboardId: 'board', turnId: 'turn-1' })

    const textAdded = (await runTool(tools.add_block, {
      block: { id: 'note', type: 'text', markdown: 'Hello' },
    })) as Record<string, unknown>
    expect(textAdded.applied).toBe(true)
    expect('lintWarnings' in textAdded).toBe(false)

    const cleanAdded = (await runTool(tools.add_block, {
      block: {
        id: 'ok_chart',
        title: 'OK',
        type: 'line',
        x: 'bucket',
        y: 'n',
        rows: 'select id, created_at, amount from models.events',
        sql: 'select {{grain: created_at}} as bucket, count(*) as n from rows group by 1 order by 1',
      },
    })) as Record<string, unknown>
    expect(cleanAdded).toMatchObject({ applied: true })
    expect('lintWarnings' in cleanAdded).toBe(false)

    const warnedAdded = (await runTool(tools.add_block, {
      block: {
        id: 'unordered_chart',
        title: 'Unordered',
        type: 'line',
        x: 'bucket',
        y: 'n',
        rows: 'select id, created_at, amount from models.events',
        sql: 'select {{grain: created_at}} as bucket, count(*) as n from rows group by 1',
      },
    })) as Record<string, unknown> & { lintWarnings?: SqlLintWarning[] }
    expect(warnedAdded.applied).toBe(true)
    expect(warnedAdded.lintWarnings?.map((w) => w.code)).toContain('missing-time-order')

    const fixedUpdate = (await runTool(tools.update_block, {
      id: 'unordered_chart',
      set: {
        sql: 'select {{grain: created_at}} as bucket, count(*) as n from rows group by 1 order by 1',
      },
    })) as Record<string, unknown>
    expect(fixedUpdate.applied).toBe(true)
    expect('lintWarnings' in fixedUpdate).toBe(false)

    const brokenUpdate = (await runTool(tools.update_block, {
      id: 'unordered_chart',
      set: { sql: 'select nonexistent from models.events' },
    })) as Record<string, unknown>
    expect(brokenUpdate.applied).toBe(false)
    expect('lintWarnings' in brokenUpdate).toBe(false)

    const clockUpdate = (await runTool(tools.update_block, {
      id: 'intro',
      set: {
        rows: 'select id, created_at from models.events where created_at >= now() - interval 1 day',
        sql: 'select count(*) as value from rows',
      },
    })) as Record<string, unknown>
    expect(clockUpdate.applied).toBe(true)
    expect('lintWarnings' in clockUpdate).toBe(false)
    const draftAfter = await engine.dashboardDraft(owner, 'board')
    expect(draftAfter.dashboard.blocks[0]).toMatchObject({ id: 'intro', clock: 'hour' })
  })

  test('redacts credential-like text from lintWarnings and stays advisory when EXPLAIN fails', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    await engine.saveDashboard(owner, {
      id: 'board',
      title: 'Board',
      blocks: [
        { id: 'intro', title: 'Intro', type: 'kpi', sql: 'select count(*) as value from models.events' },
      ],
    })
    const tools = draftTools(engine, owner, { dashboardId: 'board', turnId: 'turn-2' })
    const added = (await runTool(tools.add_block, {
      block: {
        id: 'w_password=supersecretvalue',
        title: 'Secret id',
        type: 'table',
        sql: 'select id, amount from models.events',
      },
    })) as Record<string, unknown> & { lintWarnings?: SqlLintWarning[] }
    expect(added.applied).toBe(true)
    expect(added.lintWarnings).toHaveLength(1)
    expect(JSON.stringify(added.lintWarnings)).not.toContain('supersecretvalue')
  })
})

describe('widget-specific lint rules and demo project', () => {
  test('missing-clock warns on now()/current_date/current_timestamp without clock and stays silent with clock', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    const dashboard: DashboardDef = { id: 'd', title: 'D', blocks: [] }
    for (const sql of [
      'select count(*) as value from models.events where created_at >= now() - interval 7 day',
      'select count(*) as value from models.events where created_at >= current_date - interval 7 day',
      'select count(*) as value from models.events where created_at <= current_timestamp',
    ]) {
      const widget: WidgetDef = { id: 'w', title: 'W', type: 'kpi', sql }
      expect(codes(await engine.lintWidgetBlock(owner, dashboard, widget))).toContain('missing-clock')
    }
    const clocked: WidgetDef = {
      id: 'w_ok',
      title: 'W',
      type: 'kpi',
      clock: 'day',
      sql: 'select count(*) as value from models.events where created_at >= now() - interval 7 day',
    }
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, clocked))).not.toContain('missing-clock')
  })

  test('missing-time-order warns on line/area/bar with {{grain: ...}} and no ORDER BY', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'day' }],
      blocks: [],
    }
    for (const type of ['line', 'area', 'bar'] as const) {
      const unordered: WidgetDef = {
        id: `w_${type}`,
        title: 'Series',
        type,
        sql: 'select {{grain: created_at}} as bucket, count(*) as n from models.events group by 1',
      }
      expect(codes(await engine.lintWidgetBlock(owner, dashboard, unordered))).toContain('missing-time-order')
    }
    const ordered: WidgetDef = {
      id: 'w_ordered',
      title: 'Series',
      type: 'line',
      sql: 'select {{grain: created_at}} as bucket, count(*) as n from models.events group by 1 order by 1',
    }
    const rowsOrdered: WidgetDef = {
      id: 'w_rows_ordered',
      title: 'Rows Series',
      type: 'line',
      rows: 'select id, created_at, amount from models.events',
      sql: 'select {{grain: created_at}} as bucket, count(*) as n from rows group by 1 order by 1',
    }
    const categoricalBar: WidgetDef = {
      id: 'w_cat',
      title: 'By id',
      type: 'bar',
      sql: 'select id, sum(amount) as total from models.events group by 1',
    }
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, ordered))).not.toContain('missing-time-order')
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, rowsOrdered))).not.toContain(
      'missing-time-order',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, categoricalBar))).not.toContain(
      'missing-time-order',
    )
  })

  test('unbounded-table warns on table without LIMIT over >= 50 rows and stays silent with LIMIT or small table', async () => {
    const engine = await seedProject()
    await engine.saveModel(
      owner,
      'events',
      'select id, created_at, amount from raw.events where not _deleted',
    )
    await engine.saveModel(owner, 'small', 'select id, amount from raw.events where not _deleted limit 5')
    const dashboard: DashboardDef = { id: 'd', title: 'D', blocks: [] }
    const unbounded: WidgetDef = {
      id: 't_big',
      title: 'Events',
      type: 'table',
      sql: 'select id, amount from models.events order by amount desc',
    }
    const bounded: WidgetDef = {
      id: 't_lim',
      title: 'Top Events',
      type: 'table',
      sql: 'select id, amount from models.events order by amount desc limit 25',
    }
    const rowsBounded: WidgetDef = {
      id: 't_rows_lim',
      title: 'Top Rows Events',
      type: 'table',
      rows: 'select id, amount from models.events',
      sql: 'select id, amount from rows order by amount desc limit 5',
    }
    const standaloneQAlias: WidgetDef = {
      id: 't_q_alias',
      title: 'Standalone _q',
      type: 'table',
      sql: 'select id from (select id from models.events) as _q limit 5',
    }
    const countStarTable: WidgetDef = {
      id: 't_count_star',
      title: 'Count',
      type: 'table',
      rows: 'select id, amount from models.events',
      sql: 'select count(*) as n from rows',
    }
    const scalarSubqueryTable: WidgetDef = {
      id: 't_scalar_sub',
      title: 'With Total',
      type: 'table',
      rows: 'select id, amount from models.events',
      sql: 'select id, (select sum(amount) from rows) as total from rows',
    }
    const groupByAllTable: WidgetDef = {
      id: 't_group_all',
      title: 'By Id',
      type: 'table',
      sql: 'select id, count(*) as n from models.events group by all',
    }
    const windowOverAggTable: WidgetDef = {
      id: 't_win_agg',
      title: 'Grand Total',
      type: 'table',
      sql: 'select sum(sum(amount)) over () as grand_total from models.events',
    }
    const small: WidgetDef = {
      id: 't_small',
      title: 'Small',
      type: 'table',
      sql: 'select id, amount from models.small',
    }
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, unbounded))).toContain('unbounded-table')
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, bounded))).not.toContain('unbounded-table')
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, rowsBounded))).not.toContain(
      'unbounded-table',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, standaloneQAlias))).not.toContain(
      'unbounded-table',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, countStarTable))).not.toContain(
      'unbounded-table',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, scalarSubqueryTable))).toContain(
      'unbounded-table',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, groupByAllTable))).toContain(
      'unbounded-table',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, windowOverAggTable))).not.toContain(
      'unbounded-table',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, small))).not.toContain('unbounded-table')
  })

  test('redundant-filter-map warns on identity mapping and stays silent on distinct or pinned-period override mapping', async () => {
    const engine = await seedProject()
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }],
      blocks: [],
    }
    const redundant: WidgetDef = {
      id: 'm1',
      title: 'M1',
      type: 'kpi',
      metric: 'won_revenue',
      filterMap: { region: 'region' },
    }
    const distinct: WidgetDef = {
      id: 'm2',
      title: 'M2',
      type: 'kpi',
      metric: 'won_revenue',
      filterMap: { rep: 'owner' },
    }
    const pinnedOverride: WidgetDef = {
      id: 'm3',
      title: 'M3',
      type: 'kpi',
      metric: 'won_revenue',
      period: 'last_month',
      filterMap: { period: 'period' },
    }
    const multiDateDashboard: DashboardDef = {
      id: 'd2',
      title: 'D2',
      filters: [
        { id: 'created_at', label: 'Created', type: 'date_range', default: 'last_30_days' },
        { id: 'shipped', label: 'Shipped', type: 'date_range', default: 'last_30_days' },
      ],
      blocks: [],
    }
    const disambiguatedDate: WidgetDef = {
      id: 'm4',
      title: 'M4',
      type: 'kpi',
      metric: 'won_revenue',
      filterMap: { shipped: 'shipped' },
    }
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, redundant))).toContain('redundant-filter-map')
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, distinct))).not.toContain(
      'redundant-filter-map',
    )
    expect(codes(await engine.lintWidgetBlock(owner, dashboard, pinnedOverride))).not.toContain(
      'redundant-filter-map',
    )
    expect(codes(await engine.lintWidgetBlock(owner, multiDateDashboard, disambiguatedDate))).not.toContain(
      'redundant-filter-map',
    )
  })

  test('produces zero warnings on the default demo models and sales dashboard', async () => {
    const engine = await demoEngine()
    const models = await engine.modelList(owner)
    const catalog = await engine.catalog(owner)
    for (const model of models) {
      const builtRows = catalog.find((t) => t.table === `models.${model.name}`)?.rows ?? 0
      expect(await engine.lintModelSql(owner, { name: model.name, sql: model.sql, builtRows })).toEqual([])
    }
    const sales = await engine.dashboardDefinition(owner, 'sales')
    expect(sales).toBeDefined()
    expect(await engine.lintDashboard(owner, sales!)).toEqual([])
  })
})
