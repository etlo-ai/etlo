import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { DashboardDef, EngineEvent } from '../shared/types.ts'
import {
  cleanup,
  demoEngine,
  duckdbOf,
  historyOf,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import { DraftLifecycle } from './draft-lifecycle.ts'
import type { DashboardLifecycle } from './lifecycle.ts'
import { draftScope, type ForgetTarget } from './widgets.ts'

afterEach(cleanup)

describe('DraftLifecycle concurrency', () => {
  test('an in-flight edit does not resurrect a draft discarded while checkDashboard ran and skips cacheResults', async () => {
    const engine = await demoEngine()
    await engine.dashboard(owner, 'sales')
    const saved = (await workspaceOf(engine).dashboard('sales'))!
    const events: EngineEvent[] = []
    const forgotten: ForgetTarget[] = []
    let cacheCommitted = false
    let widgetsRan = false
    let releaseCheck: (() => void) | undefined
    const checkStarted = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    let finishCheck: (() => void) | undefined
    const checkGate = new Promise<void>((resolve) => {
      finishCheck = resolve
    })
    const drafts = new DraftLifecycle({
      workspace: workspaceOf(engine),
      history: historyOf(engine),
      runner: {
        buildModels: async () => {},
        checkDashboard: async () => {
          releaseCheck?.()
          await checkGate
          return {
            ok: true,
            widgets: [],
            cacheResults: async () => {
              cacheCommitted = true
            },
          }
        },
        readDashboard: async () => [],
        widgets: async () => {
          widgetsRan = true
          return []
        },
        forgetWidgets: async (target) => {
          forgotten.push(target)
        },
      },
      dashboards: {} as DashboardLifecycle,
      mask: async (text) => text,
      emit: (event) => events.push(event),
    })

    await drafts.replace(
      owner.subject.id,
      'sales',
      {
        ...saved,
        title: 'Old draft',
        blocks: [
          ...saved.blocks,
          { id: 'live_note', type: 'text', markdown: 'Pipeline {{open_pipeline.value}}' },
        ],
      },
      'stale-head',
    )
    const inFlight = drafts.edit(
      owner.subject.id,
      'sales',
      { kind: 'update', id: 'new_deals', set: { title: 'Agent edit' } },
      { turnId: 't1', unresolvedWritten: 'report' },
    )
    await checkStarted
    await drafts.discard(owner.subject.id, 'sales')
    finishCheck?.()

    const outcome = await inFlight
    expect(outcome.applied).toBe(false)
    expect(widgetsRan).toBe(false)
    expect(cacheCommitted).toBe(false)
    expect(events).toEqual([])
    const view = await drafts.read(owner.subject.id, 'sales')
    expect(view.draft).toBe(false)
    expect(view.dashboard.title).toBe(saved.title)
    expect(forgotten.length).toBeGreaterThanOrEqual(2)
    expect(forgotten).toContainEqual(draftScope(owner.subject.id, 'sales'))
  })

  test('a discard during cacheResults cleans up the draft cache and does not resurrect the draft', async () => {
    const engine = await openTestEngine({ blank: false })
    const saved = (await workspaceOf(engine).dashboard('sales'))!
    const events: EngineEvent[] = []
    const forgotten: ForgetTarget[] = []
    let releaseCommit: (() => void) | undefined
    const commitStarted = new Promise<void>((resolve) => {
      releaseCommit = resolve
    })
    let finishCommit: (() => void) | undefined
    const commitGate = new Promise<void>((resolve) => {
      finishCommit = resolve
    })
    const drafts = new DraftLifecycle({
      workspace: workspaceOf(engine),
      history: historyOf(engine),
      runner: {
        buildModels: async () => {},
        checkDashboard: async () => ({
          ok: true,
          widgets: [],
          cacheResults: async () => {
            releaseCommit?.()
            await commitGate
          },
        }),
        readDashboard: async () => [],
        widgets: async () => [],
        forgetWidgets: async (target) => {
          forgotten.push(target)
        },
      },
      dashboards: {} as DashboardLifecycle,
      mask: async (text) => text,
      emit: (event) => events.push(event),
    })

    await drafts.replace(owner.subject.id, 'sales', { ...saved, title: 'Old draft' }, 'stale-head')
    const inFlight = drafts.edit(
      owner.subject.id,
      'sales',
      { kind: 'update', id: 'new_deals', set: { title: 'Agent edit' } },
      { turnId: 't1', unresolvedWritten: 'report' },
    )
    await commitStarted
    await drafts.discard(owner.subject.id, 'sales')
    finishCommit?.()

    const outcome = await inFlight
    expect(outcome.applied).toBe(false)
    expect(events).toEqual([])
    const view = await drafts.read(owner.subject.id, 'sales')
    expect(view.draft).toBe(false)
    expect(view.dashboard.title).toBe(saved.title)
    expect(forgotten).toEqual([draftScope(owner.subject.id, 'sales'), draftScope(owner.subject.id, 'sales')])
  })

  test('a live-value refusal does not call cacheResults', async () => {
    const engine = await openTestEngine({ blank: false })
    let cacheCommitted = false
    const drafts = new DraftLifecycle({
      workspace: workspaceOf(engine),
      history: historyOf(engine),
      runner: {
        buildModels: async () => {},
        checkDashboard: async () => ({
          ok: true,
          widgets: [],
          cacheResults: async () => {
            cacheCommitted = true
          },
        }),
        readDashboard: async () => [],
        widgets: async () => [],
        forgetWidgets: async () => {},
      },
      dashboards: {} as DashboardLifecycle,
      mask: async (text) => text,
      emit: () => {},
    })

    const outcome = await drafts.edit(
      owner.subject.id,
      'sales',
      { kind: 'add', block: { id: 'bad_note', type: 'text', markdown: 'Missing {{nope.value}}' } },
      { turnId: undefined, unresolvedWritten: 'refuse' },
    )

    expect(outcome.applied).toBe(false)
    expect(cacheCommitted).toBe(false)
  })

  test('a discard during liveValueResults followed by a live-value refusal cleans up the draft cache and skips cacheResults', async () => {
    const engine = await openTestEngine({ blank: false })
    const saved = (await workspaceOf(engine).dashboard('sales'))!
    const events: EngineEvent[] = []
    const forgotten: ForgetTarget[] = []
    let cacheCommitted = false
    let releaseWidgets: (() => void) | undefined
    const widgetsStarted = new Promise<void>((resolve) => {
      releaseWidgets = resolve
    })
    let finishWidgets: (() => void) | undefined
    const widgetsGate = new Promise<void>((resolve) => {
      finishWidgets = resolve
    })
    const drafts = new DraftLifecycle({
      workspace: workspaceOf(engine),
      history: historyOf(engine),
      runner: {
        buildModels: async () => {},
        checkDashboard: async () => ({
          ok: true,
          widgets: [],
          cacheResults: async () => {
            cacheCommitted = true
          },
        }),
        readDashboard: async () => [],
        widgets: async () => {
          releaseWidgets?.()
          await widgetsGate
          return []
        },
        forgetWidgets: async (target) => {
          forgotten.push(target)
        },
      },
      dashboards: {} as DashboardLifecycle,
      mask: async (text) => text,
      emit: (event) => events.push(event),
    })

    await drafts.replace(owner.subject.id, 'sales', { ...saved, title: 'Old draft' }, 'stale-head')
    const inFlight = drafts.edit(
      owner.subject.id,
      'sales',
      {
        kind: 'add',
        block: { id: 'bad_note', type: 'text', markdown: 'Live {{open_pipeline.value}} and {{nope.value}}' },
      },
      { turnId: 't1', unresolvedWritten: 'refuse' },
    )
    await widgetsStarted
    await drafts.discard(owner.subject.id, 'sales')
    finishWidgets?.()

    const outcome = await inFlight
    expect(outcome.applied).toBe(false)
    expect(!outcome.applied && outcome.errors).toEqual([
      { widget: '', error: 'The draft was discarded while this edit ran; try again.' },
    ])
    expect(cacheCommitted).toBe(false)
    expect(events).toEqual([])
    expect(forgotten).toEqual([draftScope(owner.subject.id, 'sales'), draftScope(owner.subject.id, 'sales')])
  })

  test('discarding a draft clears only the draft widget cache while preserving saved dashboard and explore caches', async () => {
    const engine = await demoEngine()
    const saved = (await workspaceOf(engine).dashboard('sales'))!
    const draft = {
      ...saved,
      blocks: saved.blocks.map((block) =>
        block.id === 'open_pipeline' && block.type !== 'text'
          ? {
              ...block,
              title: 'Draft pipeline',
              sql: 'select count(*) as value from models.deals where not is_closed',
            }
          : block,
      ),
    }

    await engine.dashboard(owner, 'sales')
    await engine.explore(owner, 'sales', { widgetId: 'open_pipeline' })
    expect((await engine.dashboard(owner, 'sales')).widgets[0]!.cached).toBe(true)
    expect((await engine.explore(owner, 'sales', { widgetId: 'open_pipeline' })).widget.cached).toBe(true)

    await engine.replaceDashboardDraft(owner, 'sales', draft)
    const firstDraft = await engine.dashboardDraft(owner, 'sales')
    expect(firstDraft.widgets.find((widget) => widget.id === 'open_pipeline')!.cached).toBe(false)
    const warmDraft = await engine.dashboardDraft(owner, 'sales')
    expect(warmDraft.widgets.find((widget) => widget.id === 'open_pipeline')!.cached).toBe(true)

    await engine.discardDashboardDraft(owner, 'sales')

    expect((await engine.dashboard(owner, 'sales')).widgets.every((widget) => widget.cached)).toBe(true)
    expect((await engine.explore(owner, 'sales', { widgetId: 'open_pipeline' })).widget.cached).toBe(true)

    await engine.replaceDashboardDraft(owner, 'sales', draft)
    const afterDiscard = await engine.dashboardDraft(owner, 'sales')
    expect(afterDiscard.widgets.find((widget) => widget.id === 'open_pipeline')!.cached).toBe(false)
  })
})

function recordSelects(engine: Awaited<ReturnType<typeof openTestEngine>>) {
  const duckdb = duckdbOf(engine)
  const original = duckdb.select.bind(duckdb)
  const executed: string[] = []
  duckdb.select = ((sql, maxRows, params, signal) => {
    executed.push(sql)
    return original(sql, maxRows, params, signal)
  }) as typeof duckdb.select
  return executed
}

describe('draft edit validation and cache warming', () => {
  test('executes a touched widget once, skips untouched widgets without live values, and warms the draft cache', async () => {
    const engine = await openTestEngine()
    const dashboard: DashboardDef = {
      id: 'cache_warm',
      title: 'Cache warm',
      blocks: [
        { id: 'touched', title: 'Touched', type: 'kpi', sql: 'select 1 as value' },
        { id: 'untouched', title: 'Untouched', type: 'kpi', sql: 'select 2 as value' },
      ],
    }
    await engine.saveDashboard(owner, dashboard)
    const executed = recordSelects(engine)
    const updatedSql = 'select 42 as value'

    const outcome = await engine.editDashboardDraft(owner, 'cache_warm', {
      kind: 'update',
      id: 'touched',
      set: { sql: updatedSql },
    })

    expect(outcome.applied).toBe(true)
    expect(executed).toEqual([updatedSql])

    const view = await engine.dashboardDraft(owner, 'cache_warm')
    const touched = view.widgets.find((widget) => widget.id === 'touched')!
    expect(touched.cached).toBe(true)
    expect(touched.result?.rows).toEqual([{ value: 42 }])
    expect(executed.filter((sql) => sql === updatedSql)).toHaveLength(1)
  })

  test('executes an open-bucket widget once on draft edit, evaluates its live value, and warms the draft cache', async () => {
    setSystemTime(new Date('2026-11-15T12:00:00Z'))
    onCleanup(() => setSystemTime())
    const engine = await openTestEngine()
    const baseSql =
      "select {{grain: d}} as bucket, sum(v) as total from (values (date '2026-10-01', 10), (date '2026-11-01', 20)) t(d, v) group by 1 order by 1"
    const updatedSql =
      "select {{grain: d}} as bucket, sum(v) as total from (values (date '2026-10-01', 15), (date '2026-11-01', 25)) t(d, v) group by 1 order by 1"
    const dashboard: DashboardDef = {
      id: 'open_bucket_draft',
      title: 'Open bucket draft',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'month' }],
      blocks: [
        { id: 'note', type: 'text', markdown: 'Latest complete month: {{monthly.total}}' },
        {
          id: 'monthly',
          title: 'Monthly',
          type: 'bar',
          x: 'bucket',
          y: 'total',
          completePeriodsOnly: true,
          sql: baseSql,
        },
      ],
    }
    await engine.saveDashboard(owner, dashboard)
    const executed = recordSelects(engine)

    const outcome = await engine.editDashboardDraft(owner, 'open_bucket_draft', {
      kind: 'update',
      id: 'monthly',
      set: { sql: updatedSql },
    })

    expect(outcome.applied).toBe(true)
    expect(executed).toHaveLength(1)

    const view = await engine.dashboardDraft(owner, 'open_bucket_draft')
    const monthly = view.widgets.find((widget) => widget.id === 'monthly')!
    expect(monthly.cached).toBe(true)
    expect(monthly.result?.rows).toHaveLength(1)
    expect(monthly.result?.rows[0]?.total).toBe(15)
    expect(executed).toHaveLength(1)
  })

  test('loads only missing untouched widgets referenced by live values without re-executing touched or unrelated widgets', async () => {
    const engine = await openTestEngine()
    const dashboard: DashboardDef = {
      id: 'live_refs_draft',
      title: 'Live refs draft',
      blocks: [
        { id: 'summary', type: 'text', markdown: 'Touched {{touched.value}}, Ref {{referenced.value}}' },
        { id: 'touched', title: 'Touched', type: 'kpi', sql: 'select 1 as value' },
        { id: 'referenced', title: 'Referenced', type: 'kpi', sql: 'select 200 as value' },
        { id: 'unrelated', title: 'Unrelated', type: 'kpi', sql: 'select 300 as value' },
      ],
    }
    await engine.saveDashboard(owner, dashboard)
    const executed = recordSelects(engine)
    const updatedSql = 'select 100 as value'

    const outcome = await engine.editDashboardDraft(owner, 'live_refs_draft', {
      kind: 'update',
      id: 'touched',
      set: { sql: updatedSql },
    })

    expect(outcome.applied).toBe(true)
    expect(outcome.applied && outcome.unresolved).toEqual([])
    expect(executed).toEqual([updatedSql, 'select 200 as value'])

    const textEdit = await engine.editDashboardDraft(
      owner,
      'live_refs_draft',
      {
        kind: 'update',
        id: 'summary',
        set: { markdown: 'Now {{touched.value}} and {{referenced.value}}' },
      },
      { unresolvedWritten: 'refuse' },
    )
    expect(textEdit.applied).toBe(true)
    expect(textEdit.applied && textEdit.liveValues).toEqual([
      { block: 'summary', liveValue: '{{touched.value}}', state: 'value', value: 100, format: 'plain' },
      { block: 'summary', liveValue: '{{referenced.value}}', state: 'value', value: 200, format: 'plain' },
    ])
    expect(executed).toEqual([updatedSql, 'select 200 as value'])
  })

  test('refused draft edit writes no touched-widget cache entries into the draft cache', async () => {
    const engine = await openTestEngine()
    const dashboard: DashboardDef = {
      id: 'refused_draft',
      title: 'Refused draft',
      blocks: [
        { id: 'good', title: 'Good', type: 'kpi', sql: 'select 10 as value' },
        { id: 'bad', title: 'Bad', type: 'kpi', sql: 'select 20 as value [[where {{missing}}]]' },
      ],
    }
    await engine.saveDashboard(owner, {
      ...dashboard,
      blocks: [
        { id: 'good', title: 'Good', type: 'kpi', sql: 'select 10 as value' },
        { id: 'bad', title: 'Bad', type: 'kpi', sql: 'select 20 as value' },
      ],
    })
    await engine.replaceDashboardDraft(owner, 'refused_draft', {
      ...dashboard,
      blocks: [
        { id: 'good', title: 'Good', type: 'kpi', sql: 'select 10 as value' },
        { id: 'bad', title: 'Bad', type: 'kpi', sql: 'select * from models.nope' },
      ],
    })

    const refusedFilter = await engine.editDashboardDraft(owner, 'refused_draft', {
      kind: 'filter',
      filter: { id: 'region', label: 'Region', type: 'text' },
    })

    expect(refusedFilter.applied).toBe(false)
    const view = await engine.dashboardDraft(owner, 'refused_draft')
    expect(view.widgets.find((widget) => widget.id === 'good')!.cached).toBe(false)
  })

  test('narrow draft edits skip broken filter options queries while filter edits reject them', async () => {
    const engine = await openTestEngine()
    const dashboard: DashboardDef = {
      id: 'broken_filter_draft',
      title: 'Broken filter draft',
      filters: [
        {
          id: 'region',
          label: 'Region',
          type: 'select',
          options: 'select nope from missing_options_table',
        },
      ],
      blocks: [
        { id: 'note', type: 'text', markdown: 'Initial note' },
        { id: 'kpi', title: 'KPI', type: 'kpi', sql: 'select 1 as value' },
      ],
    }
    await workspaceOf(engine).saveDashboard(dashboard)
    const executed = recordSelects(engine)

    const widgetEdit = await engine.editDashboardDraft(owner, 'broken_filter_draft', {
      kind: 'update',
      id: 'kpi',
      set: { sql: 'select 2 as value' },
    })
    expect(widgetEdit.applied).toBe(true)

    const textEdit = await engine.editDashboardDraft(owner, 'broken_filter_draft', {
      kind: 'update',
      id: 'note',
      set: { markdown: 'Updated note' },
    })
    expect(textEdit.applied).toBe(true)
    expect(executed).toEqual(['select 2 as value'])

    const filterEdit = await engine.editDashboardDraft(owner, 'broken_filter_draft', {
      kind: 'filter',
      filter: {
        id: 'region',
        label: 'Region',
        type: 'select',
        options: 'select nope from missing_options_table',
      },
    })
    expect(filterEdit.applied).toBe(false)
    expect(!filterEdit.applied && filterEdit.errors).toEqual([
      { filter: 'region', error: expect.stringContaining('Options query:') },
    ])
  })
})
