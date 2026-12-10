import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../engine.ts'
import { systemClock } from '../shared/clock.ts'
import type { DashboardDef } from '../shared/types.ts'
import {
  cleanup,
  demoEngine,
  duckdbOf,
  historyOf,
  metaOf,
  openTestEngine,
  owner,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'
import { StaleHead } from '../workspace/history.ts'
import { ProjectClock } from '../workspace/project-clock.ts'
import { cachedWidgets, checkDashboard } from './dashboards.ts'
import { dashboardScope, draftScope, WidgetCache } from './widgets.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ blank: false }))

const sales = async (engine: Engine) => (await workspaceOf(engine).dashboard('sales'))!

describe('saving', () => {
  test('dashboards are validated before saving', async () => {
    const engine = await demoEngine()
    const failed = await engine.saveDashboard(owner, {
      id: 'broken',
      title: 'Broken',
      blocks: [
        { id: 'a', title: 'A', type: 'kpi', sql: 'select count(*) as n from models.deals' },
        {
          id: 'b',
          title: 'B',
          type: 'bar',
          x: 'owner',
          y: 'total',
          sql: 'select owner, sum(amount) as pipeline from models.deals group by 1',
        },
        { id: 'c', title: 'C', type: 'table', sql: 'select * from models.nope' },
      ],
    })
    expect(failed.result.saved).toBe(false)
    expect(!failed.result.saved && failed.result.errors.map((e) => e.widget)).toEqual(['a', 'b', 'c'])
    expect(failed.commit).toBeNull()
    expect((await workspaceOf(engine).dashboards()).map((d) => d.id)).toEqual(['sales'])
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).not.toContain(
      'Saved dashboard Broken',
    )

    const saved = await engine.saveDashboard(owner, {
      id: 'owners',
      title: 'Owners',
      blocks: [
        {
          id: 'won',
          title: 'Won by owner',
          type: 'bar',
          x: 'owner',
          y: 'won',
          sql: 'select owner, sum(amount) as won from models.deals where is_won group by 1 order by 2 desc',
        },
      ],
    })
    expect(saved.result).toEqual({
      saved: true,
      dashboard: 'owners',
      blocks: 1,
      liveValues: [],
      unresolved: [],
    })
    const view = await engine.dashboard(owner, 'owners')
    expect(view.widgets[0]!.cached).toBe(true)
    expect(view.widgets[0]!.result!.rows).toHaveLength(8)
  })

  test("a dashboard's description is saved with it and read back", async () => {
    const engine = await demoEngine()
    const description = 'Where the quarter stands: what closed, and what is still open.'
    const saved = await engine.saveDashboard(owner, { ...(await sales(engine)), description })
    expect(saved.result.saved).toBe(true)
    expect((await engine.dashboard(owner, 'sales')).dashboard.description).toBe(description)
  })

  test('a blank or multi-line title and an overlong description are refused, naming what to change; a title is one line, since a second line of its history entry would read as a trailer', async () => {
    const engine = await demoEngine()
    const before = await sales(engine)
    const errors = async (change: object) => {
      const saved = await engine.saveDashboard(owner, { ...before, ...change })
      return saved.result.saved ? [] : saved.result.errors.map((error) => error.error)
    }
    expect(await errors({ title: '  ' })).toEqual(['A dashboard needs a title; type one'])
    expect(await errors({ title: 'Sales\nCo-Authored-By: x' })).toEqual([
      'A dashboard title is one line; remove the line breaks',
    ])
    expect(await errors({ description: 'x'.repeat(281) })).toEqual([
      'A dashboard description is at most 280 characters (this one has 281); shorten it to a sentence or two',
    ])
    expect((await sales(engine)).title).toBe(before.title)
  })

  test('runs each widget query once on save and still caches results and reports timings', async () => {
    const engine = await demoEngine()
    await engine.metricList(owner)
    const duckdb = duckdbOf(engine)
    const originalSelect = duckdb.select.bind(duckdb)
    let selects = 0
    duckdb.select = ((sql, maxRows, params) => {
      selects++
      return originalSelect(sql, maxRows, params)
    }) as typeof duckdb.select

    const blocks = Array.from({ length: 5 }, (_, index) => ({
      id: `w${index}`,
      title: `W${index}`,
      type: 'kpi' as const,
      sql: `select count(*) + ${index} as value from models.deals`,
    }))
    const saved = await engine.saveDashboard(owner, { id: 'once', title: 'Once', blocks })

    expect(saved.result.saved).toBe(true)
    expect(selects).toBe(5)
    expect('work' in saved && saved.work.widgets.filter((time) => time.query.kind === 'ran')).toHaveLength(5)
    const view = await engine.dashboard(owner, 'once')
    expect(view.widgets.every((widget) => widget.cached)).toBe(true)
  })

  test('does not write to widget_cache when a save is refused', async () => {
    const engine = await demoEngine()
    const refused = await engine.saveDashboard(
      owner,
      {
        id: 'refused',
        title: 'Refused',
        blocks: [
          { id: 'w1', title: 'W1', type: 'kpi', sql: 'select count(*) as value from models.deals' },
          { id: 't1', type: 'text', markdown: 'Total {{missing.value}}' },
        ],
      },
      { unresolvedWritten: 'refuse' },
    )

    expect(refused.result.saved).toBe(false)
    expect(cachedRefs(engine).filter((ref) => ref.startsWith('refused/'))).toEqual([])
  })

  test('deferred cache write does not overwrite a cache entry populated during changes.make', async () => {
    const engine = await demoEngine()
    const randomDash = {
      id: 'rand',
      title: 'Before',
      blocks: [{ id: 'r', title: 'R', type: 'kpi' as const, sql: 'select random() as value' }],
    }
    await workspaceOf(engine).saveDashboard(randomDash)
    let beforeValue: unknown
    await engine.saveDashboard(
      owner,
      { ...randomDash, title: 'After' },
      {
        changes: {
          make: async (change) => {
            const view = await engine.dashboard(owner, 'rand')
            beforeValue = view.widgets[0]!.result!.rows[0]!.value
            const result = await change.run()
            return { result, commit: null, head: null }
          },
        },
      },
    )

    const after = await engine.dashboard(owner, 'rand')
    expect(after.widgets[0]!.result!.rows[0]!.value).toBe(beforeValue)
  })
})

describe('editing in place', () => {
  test('a rename after a text save keeps the new text', async () => {
    const engine = await openTestEngine({ blank: false })
    const before = await sales(engine)

    await engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Edited' })
    const renamed = await engine.renameDashboard(owner, 'sales', '  Pipeline  ')
    expect(renamed.result.title).toBe('Pipeline')

    const after = await sales(engine)
    expect(after.title).toBe('Pipeline')
    const intro = after.blocks.find((block) => block.id === 'intro')!
    expect(intro.type === 'text' && intro.markdown).toBe('Edited')
    expect(after.blocks.map((block) => block.id)).toEqual(before.blocks.map((block) => block.id))
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual([
      'Renamed dashboard: Sales pipeline → Pipeline',
      'Edited text: Sales pipeline',
      'Initial project',
    ])
  })

  test('a stale If-Match on a text save is refused', async () => {
    const engine = await openTestEngine({ blank: false })
    const head = (await historyOf(engine).head())!
    await engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'First' }, { ifMatch: head })

    await expect(
      engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Second' }, { ifMatch: head }),
    ).rejects.toBeInstanceOf(StaleHead)

    const current = await sales(engine)
    const intro = current.blocks.find((block) => block.id === 'intro')!
    expect(intro.type === 'text' && intro.markdown).toBe('First')
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual([
      'Edited text: Sales pipeline',
      'Initial project',
    ])
  })

  test('a rename with an empty title or a line break is refused', async () => {
    const engine = await sharedEngine()
    await expect(engine.renameDashboard(owner, 'sales', '   ')).rejects.toThrow(
      'A dashboard needs a title; type one, or keep "Sales pipeline"',
    )
    await expect(engine.renameDashboard(owner, 'sales', 'Two\nlines')).rejects.toThrow(
      'A dashboard title is one line; remove the line breaks',
    )
    expect((await sales(engine)).title).toBe('Sales pipeline')
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])
  })

  test('an edit to an unknown dashboard names it', async () => {
    const engine = await sharedEngine()
    await expect(engine.renameDashboard(owner, 'nope', 'Title')).rejects.toThrow('Unknown dashboard "nope"')
    await expect(engine.editTextBlock(owner, 'nope', 'intro', { markdown: 'x' })).rejects.toThrow(
      'Unknown dashboard "nope"',
    )
    await expect(engine.deleteDashboard(owner, 'nope')).rejects.toThrow('Unknown dashboard "nope"')
  })
})

const cachedRefs = (engine: Engine) => metaOf(engine).widgetCache.refs()

const cachedRefsOf = (engine: Engine, widget: string) =>
  cachedRefs(engine).filter((ref) => ref === widget || ref.startsWith(`${widget}#`))

describe('deleting', () => {
  test('removes the file as one entry, which undo restores', async () => {
    const engine = await openTestEngine({ blank: false })
    const removed = await engine.deleteDashboard(owner, 'sales')
    expect(await workspaceOf(engine).dashboards()).toEqual([])
    const [latest] = await engine.historyEntries(owner)
    expect(latest!.title).toBe('Removed dashboard Sales pipeline')
    expect(latest!.id).toBe(removed.commit!)

    await engine.undo(owner, { id: latest!.id })
    expect((await workspaceOf(engine).dashboards()).map((dashboard) => dashboard.id)).toEqual(['sales'])
  })

  test("removes the dashboard's cached widget rows", async () => {
    const engine = await demoEngine()
    await engine.dashboard(owner, 'sales')
    expect(cachedRefs(engine).some((ref) => ref.startsWith('sales/'))).toBe(true)

    await engine.deleteDashboard(owner, 'sales')

    expect(cachedRefs(engine).filter((ref) => ref.startsWith('sales/'))).toEqual([])
  })

  test('a save that removes a widget removes its cached rows and keeps the others', async () => {
    const engine = await demoEngine()
    await engine.dashboard(owner, 'sales')
    const dashboard = await sales(engine)
    const widgets = dashboard.blocks.filter((block) => cachedRefsOf(engine, `sales/${block.id}`).length > 0)
    const [removed, ...kept] = widgets
    expect(kept.length).toBeGreaterThan(0)

    await engine.saveDashboard(owner, {
      ...dashboard,
      blocks: dashboard.blocks.filter((block) => block !== removed),
    })

    expect(cachedRefsOf(engine, `sales/${removed!.id}`)).toEqual([])
    expect(kept.filter((block) => cachedRefsOf(engine, `sales/${block.id}`).length === 0)).toEqual([])
  })

  test('deleting a dashboard clears its explore entries too', async () => {
    const engine = await demoEngine()
    const first = await engine.explore(owner, 'sales', { widgetId: 'open_pipeline' })
    expect(first.widget.cached).toBe(false)
    const warm = await engine.explore(owner, 'sales', { widgetId: 'open_pipeline' })
    expect(warm.widget.cached).toBe(true)

    const removed = await engine.deleteDashboard(owner, 'sales')
    await engine.undo(owner, { id: removed.commit! })

    const afterUndo = await engine.explore(owner, 'sales', { widgetId: 'open_pipeline' })
    expect(afterUndo.widget.cached).toBe(false)
  })

  test('a save that removes a widget clears its explore entries while keeping other widgets warm', async () => {
    const engine = await demoEngine()
    const dashboard = await sales(engine)
    const removedId = 'open_pipeline'
    const keptId = 'win_rate'

    await engine.explore(owner, 'sales', { widgetId: removedId })
    await engine.explore(owner, 'sales', { widgetId: keptId })
    expect((await engine.explore(owner, 'sales', { widgetId: removedId })).widget.cached).toBe(true)
    expect((await engine.explore(owner, 'sales', { widgetId: keptId })).widget.cached).toBe(true)

    const withoutOne = await engine.saveDashboard(owner, {
      ...dashboard,
      blocks: dashboard.blocks.filter((block) => block.id !== removedId),
    })
    expect(withoutOne.result.saved).toBe(true)
    expect((await engine.explore(owner, 'sales', { widgetId: keptId })).widget.cached).toBe(true)

    const restored = await engine.saveDashboard(owner, dashboard)
    expect(restored.result.saved).toBe(true)
    expect((await engine.explore(owner, 'sales', { widgetId: removedId })).widget.cached).toBe(false)
    expect((await engine.explore(owner, 'sales', { widgetId: keptId })).widget.cached).toBe(true)
  })
})

describe('scoped and subset checkDashboard', () => {
  async function openCheckContext() {
    const engine = await openTestEngine()
    const db = duckdbOf(engine)
    const projectClock = new ProjectClock({
      workspace: workspaceOf(engine),
      warehouse: db,
      clock: systemClock,
    })
    await projectClock.load()
    const cache = new WidgetCache(db, metaOf(engine).widgetCache, () => projectClock.localTime)
    const revisions = engine['revisions']
    return {
      db,
      cache,
      revisions,
      clock: projectClock.moment,
      context: { db, cache, revisions, clock: projectClock.moment },
    }
  }

  test('defaults to saved-dashboard scope and isolates draft-scoped cache commits', async () => {
    const { cache, revisions, clock, context } = await openCheckContext()
    const dashboard: DashboardDef = {
      id: 'scoped_dash',
      title: 'Scoped',
      blocks: [{ id: 'w1', title: 'W1', type: 'kpi', sql: 'select 7 as value' }],
    }

    const draft = draftScope('alice', 'scoped_dash')
    const draftCheck = await checkDashboard(context, dashboard, { scope: draft })
    expect(draftCheck.ok).toBe(true)
    if (!draftCheck.ok) throw new Error('expected ok')
    await draftCheck.cacheResults()

    const currentRevisions = await revisions.all()
    expect(await cachedWidgets(cache, currentRevisions, clock, dashboard, {}, draft)).toMatchObject([
      { id: 'w1', cached: true, result: { rows: [{ value: 7 }] } },
    ])
    expect(
      await cachedWidgets(cache, currentRevisions, clock, dashboard, {}, dashboardScope('scoped_dash')),
    ).toBeNull()

    const defaultCheck = await checkDashboard(context, dashboard)
    expect(defaultCheck.ok).toBe(true)
    if (!defaultCheck.ok) throw new Error('expected ok')
    await defaultCheck.cacheResults()

    expect(
      await cachedWidgets(cache, currentRevisions, clock, dashboard, {}, dashboardScope('scoped_dash')),
    ).toMatchObject([{ id: 'w1', cached: true, result: { rows: [{ value: 7 }] } }])
  })

  test('runs filter options SQL only on full checks and skips untouched widgets when only is set', async () => {
    const { db, context } = await openCheckContext()
    const executedSql: string[] = []
    const originalSelect = db.select.bind(db)
    db.select = ((sql, maxRows, params, signal) => {
      executedSql.push(sql)
      return originalSelect(sql, maxRows, params, signal)
    }) as typeof db.select

    const dashboard: DashboardDef = {
      id: 'subset_dash',
      title: 'Subset',
      filters: [
        {
          id: 'broken_filter',
          label: 'Broken',
          type: 'select',
          options: 'select nope from missing_options_table',
        },
      ],
      blocks: [
        { id: 'w1', title: 'W1', type: 'kpi', sql: 'select 1 as value' },
        { id: 'w2', title: 'W2', type: 'kpi', sql: 'select 2 as value from missing_widget_table' },
      ],
    }

    const subsetCheck = await checkDashboard(context, dashboard, { only: ['w1'] })
    expect(subsetCheck.ok).toBe(true)
    if (!subsetCheck.ok) throw new Error('expected ok')
    expect(subsetCheck.widgets.map((widget) => widget.id)).toEqual(['w1'])
    expect(executedSql).toEqual(['select 1 as value'])

    const emptySubsetCheck = await checkDashboard(context, dashboard, { only: [] })
    expect(emptySubsetCheck.ok).toBe(true)
    if (!emptySubsetCheck.ok) throw new Error('expected ok')
    expect(emptySubsetCheck.widgets).toEqual([])
    expect(executedSql).toEqual(['select 1 as value'])

    const fullCheck = await checkDashboard(context, dashboard)
    expect(fullCheck.ok).toBe(false)
    if (fullCheck.ok) throw new Error('expected failure')
    expect(fullCheck.errors).toEqual([
      { filter: 'broken_filter', error: expect.stringContaining('Options query:') },
      { widget: 'w2', error: expect.stringContaining('missing_widget_table') },
    ])
  })

  test('still enforces header, filter-definition, duplicate-block-id, and empty-text checks on subset validation', async () => {
    const { context } = await openCheckContext()
    const invalid: DashboardDef = {
      id: 'invalid_subset',
      title: '   ',
      filters: [
        { id: 'dup', label: 'A', type: 'text' },
        { id: 'dup', label: 'B', type: 'text' },
      ],
      blocks: [
        { id: 'w1', title: 'W1', type: 'kpi', sql: 'select 1 as value' },
        { id: 'w1', type: 'text', markdown: 'Duplicate id with widget' },
        { id: 'blank', type: 'text', markdown: '  \n ' },
      ],
    }

    const checked = await checkDashboard(context, invalid, { only: [] })
    expect(checked.ok).toBe(false)
    if (checked.ok) throw new Error('expected failure')
    expect(checked.errors).toEqual([
      { error: 'A dashboard needs a title; type one' },
      { error: expect.stringContaining('dup') },
      { widget: 'w1', error: expect.stringContaining('Duplicate block id') },
      { widget: 'blank', error: expect.stringContaining('no markdown') },
    ])
  })

  test('accepts valid seriesColors and rejects invalid color tokens in headerProblems', async () => {
    const { context } = await openCheckContext()
    const base: DashboardDef = {
      id: 'colors',
      title: 'Colors',
      syncColors: true,
      blocks: [{ id: 'w1', title: 'W1', type: 'kpi', sql: 'select 1 as value' }],
    }

    const ok = await checkDashboard(context, {
      ...base,
      seriesColors: { Enterprise: 'chart-2', SMB: '#216ee1', Mid: 'oklch(0.6 0.15 240)' },
    })
    expect(ok.ok).toBe(true)

    const bad = await checkDashboard(context, {
      ...base,
      seriesColors: { Enterprise: 'chart-9', SMB: 'url(evil)' },
    })
    expect(bad.ok).toBe(false)
    if (bad.ok) throw new Error('expected failure')
    expect(bad.errors).toEqual([
      { error: expect.stringContaining('seriesColors.Enterprise') },
      { error: expect.stringContaining('seriesColors.SMB') },
    ])
  })
})
