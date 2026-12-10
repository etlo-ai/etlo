import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { converse, scriptedModel, step, toolOutput, user } from '../agent/agent-fixtures.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  anyoneAs,
  cleanup,
  demoEngine,
  duckdbOf,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { ProjectLineage } from './project-lineage.ts'
import type { LineageResult } from './types.ts'

afterEach(cleanup)

describe('the lineage of the whole project', () => {
  test('answers every table in one call, a model not built yet too, each as its own table lineage', async () => {
    const engine = await demoEngine()
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'not_built_yet.sql'),
      'select id from models.deals',
    )
    const port = serveTestEngine(engine, 't', anyoneAs(viewer)).port!

    const response = await fetch(`http://127.0.0.1:${port}/api/lineage`, {
      headers: { authorization: 'Bearer t' },
    })

    expect(response.status).toBe(200)
    const { tables } = (await response.json()) as { tables: LineageResult[] }
    expect(tables.map((each) => each.target.table)).toEqual([
      'demo.company',
      'demo.deal',
      'demo.owner',
      'models.deals',
      'models.monthly_revenue',
      'models.not_built_yet',
    ])
    for (const each of tables) expect(each).toEqual(await engine.lineage(owner, each.target.table))
  })

  test('rows changing in a table leave the SQL analyzed as it was; a changed model has it analyzed again', async () => {
    const engine = await demoEngine()
    const db = duckdbOf(engine)
    const before = await engine.projectLineage(owner)
    const parse = db.parseSqlAst.bind(db)
    let parsed = 0
    db.parseSqlAst = (sql) => {
      parsed++
      return parse(sql)
    }
    onCleanup(() => {
      db.parseSqlAst = parse
    })

    await db.write((conn) => conn.run('update demo.deal set amount = amount + 1'))
    await engine['revisions'].check('demo', 'deal')
    expect(await engine.projectLineage(owner)).toEqual(before)
    expect(parsed).toBe(0)

    await writeFile(join(workspaceOf(engine).root, 'models', 'deal_ids.sql'), 'select id from models.deals')
    const after = await engine.projectLineage(owner)
    expect(after.tables.map((each) => each.target.table)).toContain('models.deal_ids')
    expect(parsed).toBeGreaterThan(0)
  })

  test('a table whose name ends in a space is answered with the rest, not in place of them', async () => {
    const engine = await demoEngine()
    await duckdbOf(engine).write((conn) => conn.run('create table demo."orders " (id integer)'))
    await engine['revisions'].check('demo', 'orders ')

    const { tables } = await engine.projectLineage(owner)

    expect(tables.map((each) => each.target.table)).toContain('demo.orders ')
    expect(tables.map((each) => each.target.table)).toContain('models.deals')
  })

  test('SQL that DuckDB failed to read once is analyzed again when rows next change', async () => {
    const engine = await demoEngine()
    const db = duckdbOf(engine)
    const whole = await engine.projectLineage(owner)
    const parse = db.parseSqlAst.bind(db)
    onCleanup(() => {
      db.parseSqlAst = parse
    })

    db.parseSqlAst = async () => ({ kind: 'error', errorType: 'exception', message: 'connection lost' })
    await writeFile(join(workspaceOf(engine).root, 'models', 'deal_names.sql'), 'select name from demo.deal')
    const broken = await engine.projectLineage(owner)
    expect(broken.tables.find((each) => each.target.table === 'models.deals')?.partial).toBe(true)

    db.parseSqlAst = parse
    await db.write((conn) => conn.run('update demo.deal set amount = amount + 1'))
    await engine['revisions'].check('demo', 'deal')
    const mended = await engine.projectLineage(owner)

    expect(mended.tables.find((each) => each.target.table === 'models.deals')).toEqual(
      whole.tables.find((each) => each.target.table === 'models.deals')!,
    )
  })

  test('parses each distinct SQL at most once and masks shared partial nodes in a single batch', async () => {
    const engine = await demoEngine()
    const root = workspaceOf(engine).root
    await writeFile(join(root, 'models', 'broken_sql.sql'), 'select from where models.deals')
    await writeFile(
      join(root, 'models', 'partial_star.sql'),
      'select * from unknown_schema.missing join models.deals on true',
    )
    await workspaceOf(engine).saveDashboard({
      id: 'partial_board',
      title: 'Partial board',
      blocks: [
        { id: 'w1', title: 'Broken 1', type: 'kpi', sql: 'select from where models.deals' },
        { id: 'w2', title: 'Broken 2', type: 'kpi', sql: 'select from where models.deals' },
      ],
    })

    const db = duckdbOf(engine)
    const parse = db.parseSqlAst.bind(db)
    const parseCounts = new Map<string, number>()
    db.parseSqlAst = (sql) => {
      parseCounts.set(sql, (parseCounts.get(sql) ?? 0) + 1)
      return parse(sql)
    }
    onCleanup(() => {
      db.parseSqlAst = parse
    })

    let maskCalls = 0
    const projectLineage = new ProjectLineage({
      db,
      workspace: workspaceOf(engine),
      revisions: engine['revisions'],
      mask: async (texts) => {
        maskCalls++
        return texts.map((text) => text.replaceAll('unknown_schema', '[redacted]'))
      },
    })

    const { tables } = await projectLineage.ofEveryTable()
    expect(tables.filter((each) => each.partial).length).toBeGreaterThan(2)
    expect(maskCalls).toBe(1)
    for (const [, count] of parseCounts) expect(count).toBe(1)

    for (const each of tables) {
      expect(each).toEqual(await projectLineage.lineage(each.target.table, undefined))
    }
  })
})

describe('end-to-end column lineage in the engine', () => {
  test('traces demo.deal.amount through models.deals to widgets and live values', async () => {
    const engine = await demoEngine()

    const result = await engine.lineage(owner, 'demo.deal', 'amount')

    expect(result.target).toEqual({ table: 'demo.deal', tableKind: 'source', column: 'amount' })
    expect(result.partial).toBe(false)
    expect(result.upstream).toEqual({ tables: [], projection: [], filters: [] })
    expect(result.downstream.models).toContainEqual({
      table: 'models.deals',
      model: 'deals',
      column: 'amount',
      via: 'projection',
      clauses: [],
      direct: true,
      partial: false,
    })
    expect(result.downstream.widgets).toContainEqual({
      dashboardId: 'sales',
      dashboardTitle: 'Sales pipeline',
      widgetId: 'won_revenue',
      widgetTitle: 'Won revenue',
      column: 'value',
      via: 'projection',
      clauses: [],
      partial: false,
    })
    expect(result.downstream.widgets).toContainEqual({
      dashboardId: 'sales',
      dashboardTitle: 'Sales pipeline',
      widgetId: 'pipeline_by_owner',
      widgetTitle: 'Open pipeline by owner',
      column: 'pipeline',
      via: 'projection',
      clauses: [],
      partial: false,
    })
    expect(result.downstream.liveValues).toContainEqual({
      dashboardId: 'sales',
      dashboardTitle: 'Sales pipeline',
      blockId: 'intro',
      widgetId: 'won_revenue',
      widgetTitle: 'Won revenue',
      column: 'value',
      liveValue: '{{won_revenue.value}}',
      via: 'projection',
    })
    expect(result.downstream.liveValues).toContainEqual({
      dashboardId: 'sales',
      dashboardTitle: 'Sales pipeline',
      blockId: 'intro',
      widgetId: 'won_revenue',
      widgetTitle: 'Won revenue',
      column: 'value',
      liveValue: '{{won_revenue.change}}',
      via: 'projection',
    })
    expect(result.downstream.liveValues).toContainEqual({
      dashboardId: 'sales',
      dashboardTitle: 'Sales pipeline',
      blockId: 'intro',
      widgetId: 'pipeline_by_owner',
      widgetTitle: 'Open pipeline by owner',
      column: 'pipeline',
      liveValue: '{{pipeline_by_owner.pipeline: first}}',
      via: 'projection',
    })
  })

  test('traces upstream sources, star exclusions with bookkeeping columns, unions, and filter separation', async () => {
    const engine = await demoEngine()
    await engine.editSource(owner, 'demo', { config: {}, deletes: 'mark' })
    await engine.sync(owner, 'demo')

    await engine.saveModel(
      owner,
      'clean_deals',
      'select * exclude (_deleted, _synced_at, _sync_errors) replace (amount * 2 as amount) from demo.deal where not _deleted',
    )
    await engine.saveModel(
      owner,
      'deal_union',
      'select id, amount as rev, closed_at from models.clean_deals union all select id, amount, closed_at from models.deals',
    )

    const revLineage = await engine.lineage(owner, 'models.deal_union', 'rev')
    expect(revLineage.partial).toBe(false)
    expect(revLineage.upstream.projection).toContainEqual({
      table: 'models.clean_deals',
      tableKind: 'model',
      column: 'amount',
      direct: true,
    })
    expect(revLineage.upstream.projection).toContainEqual({
      table: 'models.deals',
      tableKind: 'model',
      column: 'amount',
      direct: true,
    })
    expect(revLineage.upstream.projection).toContainEqual({
      table: 'demo.deal',
      tableKind: 'source',
      column: 'amount',
      direct: false,
    })
    expect(revLineage.upstream.projection.some((item) => item.column === '_deleted')).toBe(false)
    expect(revLineage.upstream.filters).toContainEqual({
      table: 'demo.deal',
      tableKind: 'source',
      column: '_deleted',
      clauses: ['where'],
      direct: false,
    })

    const deletedLineage = await engine.lineage(owner, 'demo.deal', '_deleted')
    expect(deletedLineage.downstream.models).toContainEqual({
      table: 'models.clean_deals',
      model: 'clean_deals',
      column: null,
      via: 'filter',
      clauses: ['where'],
      direct: true,
      partial: false,
    })
    expect(deletedLineage.downstream.models.some((item) => item.via === 'projection')).toBe(false)
    expect(deletedLineage.downstream.liveValues).toEqual([])
  })

  test('traces compiled {{period}} and {{grain}} widget placeholders to underlying columns', async () => {
    const engine = await demoEngine()
    const dashboard: DashboardDef = {
      id: 'grain_board',
      title: 'Grain board',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
      ],
      blocks: [
        {
          id: 'summary',
          type: 'text',
          markdown: 'Latest bucket {{trend.bucket}} had {{trend.total}}.',
        },
        {
          id: 'trend',
          title: 'Revenue trend',
          type: 'line',
          x: 'bucket',
          y: 'total',
          sql: 'select {{grain: closed_at}} as bucket, sum(amount) as total from models.deals where {{period: closed_at}} group by 1',
        },
      ],
    }
    await engine.saveDashboard(owner, dashboard)

    const closedAtLineage = await engine.lineage(owner, 'models.deals', 'closed_at')
    expect(closedAtLineage.downstream.widgets).toContainEqual({
      dashboardId: 'grain_board',
      dashboardTitle: 'Grain board',
      widgetId: 'trend',
      widgetTitle: 'Revenue trend',
      column: 'bucket',
      via: 'projection',
      clauses: [],
      partial: false,
    })
    expect(closedAtLineage.downstream.widgets).toContainEqual({
      dashboardId: 'grain_board',
      dashboardTitle: 'Grain board',
      widgetId: 'trend',
      widgetTitle: 'Revenue trend',
      column: null,
      via: 'filter',
      clauses: ['where'],
      partial: false,
    })
    expect(closedAtLineage.downstream.liveValues).toContainEqual({
      dashboardId: 'grain_board',
      dashboardTitle: 'Grain board',
      blockId: 'summary',
      widgetId: 'trend',
      widgetTitle: 'Revenue trend',
      column: 'bucket',
      liveValue: '{{trend.bucket}}',
      via: 'projection',
    })
  })

  test('returns best-effort table links and marks partial for syntax errors and dynamic query_table()', async () => {
    const engine = await demoEngine()
    const root = workspaceOf(engine).root
    await writeFile(join(root, 'models', 'broken_sql.sql'), 'select from where models.deals')
    await writeFile(join(root, 'models', 'dynamic_deals.sql'), "select * from query_table('models.deals')")

    const dealsLineage = await engine.lineage(owner, 'models.deals', 'amount')
    expect(dealsLineage.partial).toBe(true)
    expect(dealsLineage.downstream.models).toContainEqual({
      table: 'models.broken_sql',
      model: 'broken_sql',
      column: null,
      via: 'table',
      clauses: [],
      direct: true,
      partial: true,
    })
    expect(dealsLineage.downstream.models).toContainEqual({
      table: 'models.dynamic_deals',
      model: 'dynamic_deals',
      column: null,
      via: 'table',
      clauses: [],
      direct: true,
      partial: true,
    })
    expect(dealsLineage.partialNodes.map((node) => node.id).sort()).toEqual([
      'models.broken_sql',
      'models.dynamic_deals',
    ])

    const brokenLineage = await engine.lineage(owner, 'models.broken_sql')
    expect(brokenLineage.partial).toBe(true)
    expect(brokenLineage.upstream.tables).toContainEqual({
      table: 'models.deals',
      tableKind: 'model',
      direct: true,
      partial: false,
    })

    await workspaceOf(engine).saveDashboard({
      id: 'partial_board',
      title: 'Partial board',
      blocks: [
        { id: 'note', type: 'text', markdown: 'Value: {{broken_w.total}}' },
        { id: 'broken_w', title: 'Broken widget', type: 'kpi', sql: 'select from where models.deals' },
      ],
    })
    const withPartialWidget = await engine.lineage(owner, 'models.deals', 'amount')
    expect(withPartialWidget.downstream.widgets).toContainEqual({
      dashboardId: 'partial_board',
      dashboardTitle: 'Partial board',
      widgetId: 'broken_w',
      widgetTitle: 'Broken widget',
      column: null,
      via: 'table',
      clauses: [],
      partial: true,
    })
    expect(withPartialWidget.downstream.liveValues).toContainEqual({
      dashboardId: 'partial_board',
      dashboardTitle: 'Partial board',
      blockId: 'note',
      widgetId: 'broken_w',
      widgetTitle: 'Broken widget',
      column: 'total',
      liveValue: '{{broken_w.total}}',
      via: 'table',
    })
    expect(withPartialWidget.partialNodes).toContainEqual(
      expect.objectContaining({
        kind: 'widget',
        id: 'broken_w',
        dashboardId: 'partial_board',
      }),
    )
  })

  test('exposes table and column lineage over the read-only HTTP route and get_lineage agent tool', async () => {
    const { model, prompts } = scriptedModel([
      step({ tool: 'get_lineage', input: { table: 'demo.owner', column: 'name' } }),
      step({ text: 'Checked lineage.' }),
    ])
    const engine = await demoEngine({ languageModel: async () => model })
    const port = serveTestEngine(engine, 't', anyoneAs(viewer)).port!

    const response = await fetch(
      `http://127.0.0.1:${port}/api/tables/${encodeURIComponent('models.deals')}/lineage?column=amount`,
      { headers: { authorization: 'Bearer t' } },
    )
    expect(response.status).toBe(200)
    const body = (await response.json()) as LineageResult
    expect(body.target).toEqual({ table: 'models.deals', tableKind: 'model', column: 'amount' })
    expect(body.expression).toBe('d.amount')
    expect(body.upstream.projection).toEqual([
      { table: 'demo.deal', tableKind: 'source', column: 'amount', direct: true },
    ])

    const tableResponse = await fetch(
      `http://127.0.0.1:${port}/api/tables/${encodeURIComponent('models.deals')}/lineage`,
      { headers: { authorization: 'Bearer t' } },
    )
    expect(tableResponse.status).toBe(200)
    const tableBody = (await tableResponse.json()) as LineageResult
    expect(tableBody.target).toEqual({ table: 'models.deals', tableKind: 'model', column: null })
    expect(tableBody.expression).toBeUndefined()
    expect(tableBody.columns.find((col) => col.column === 'owner')?.upstream).toEqual([
      { table: 'demo.owner', tableKind: 'source', column: 'name', direct: true },
    ])
    expect(tableBody.downstream.widgets.length).toBeGreaterThan(0)
    expect(tableBody.downstream.liveValues.length).toBeGreaterThan(0)

    await converse(engine, { messages: [user('What uses demo.owner.name?')] })
    const output = toolOutput(prompts.at(-1), 'get_lineage').value as LineageResult
    expect(output.downstream.models).toContainEqual(
      expect.objectContaining({ table: 'models.deals', column: 'owner', via: 'projection' }),
    )
    expect(output.downstream.liveValues).toContainEqual(
      expect.objectContaining({
        dashboardId: 'sales',
        widgetId: 'pipeline_by_owner',
        liveValue: '{{pipeline_by_owner.owner: first}}',
      }),
    )
  })

  test('traces comparison and literal change live values at column level and resolves unbuilt models topologically', async () => {
    const engine = await openTestEngine()
    const dir = join(workspaceOf(engine).root, 'models')
    await writeFile(join(dir, 'a_top.sql'), 'select * from models.z_base\n')
    await writeFile(
      join(dir, 'z_base.sql'),
      'select 100 as amount, 20 as delta, 50 as prev_amt, true as active\n',
    )

    await workspaceOf(engine).saveDashboard({
      id: 'compare_board',
      title: 'Compare board',
      blocks: [
        {
          id: 'rev',
          type: 'kpi',
          title: 'Rev',
          sql: 'select sum(amount) as value, sum(delta) as change, sum(prev_amt) as comparison from models.a_top where active',
        },
        {
          id: 'summary',
          type: 'text',
          markdown: 'Change {{rev.change}} vs {{rev.comparison}}.',
        },
      ],
    })

    const topLineage = await engine.lineage(owner, 'models.a_top', 'amount')
    expect(topLineage.partial).toBe(false)
    expect(topLineage.upstream.projection).toEqual([
      { table: 'models.z_base', tableKind: 'model', column: 'amount', direct: true },
    ])

    const deltaLineage = await engine.lineage(owner, 'models.z_base', 'delta')
    expect(deltaLineage.downstream.liveValues).toContainEqual(
      expect.objectContaining({
        dashboardId: 'compare_board',
        widgetId: 'rev',
        column: 'change',
        liveValue: '{{rev.change}}',
        via: 'projection',
      }),
    )

    const compLineage = await engine.lineage(owner, 'models.z_base', 'prev_amt')
    expect(compLineage.downstream.liveValues).toContainEqual(
      expect.objectContaining({
        dashboardId: 'compare_board',
        widgetId: 'rev',
        column: 'comparison',
        liveValue: '{{rev.comparison}}',
        via: 'projection',
      }),
    )

    const filterLineage = await engine.lineage(owner, 'models.z_base', 'active')
    expect(filterLineage.downstream.liveValues).toEqual([])
  })
})
