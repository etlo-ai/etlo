import { afterEach, describe, expect, test } from 'bun:test'
import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../engine.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import {
  cleanup,
  historyOf,
  member,
  demoEngine,
  onCleanup,
  onceForAllTests,
  owner,
  recordingLogger,
  workspaceOf,
} from '../testing/harness.ts'
import { StaleHead } from '../workspace/history.ts'
import type { FilterValues } from './filters.ts'

afterEach(cleanup)

const sales = async (engine: Engine) => (await workspaceOf(engine).dashboard('sales'))!
const draftView = (engine: Engine, values?: FilterValues) => engine.dashboardDraft(owner, 'sales', values)
const widgetOf = (view: Awaited<ReturnType<Engine['dashboardDraft']>>, id: string) =>
  view.widgets.find((w) => w.id === id)!

function withWidget(dashboard: DashboardDef, id: string, patch: Partial<WidgetDef>): DashboardDef {
  const blocks = dashboard.blocks.map((block) =>
    block.id === id && block.type !== 'text' ? { ...block, ...patch } : block,
  )
  return { ...dashboard, blocks }
}

function titleOf(dashboard: DashboardDef, id: string) {
  const block = dashboard.blocks.find((candidate) => candidate.id === id)
  return block && block.type !== 'text' ? block.title : undefined
}

describe("a draft's results", () => {
  const sharedDemo = onceForAllTests(() => demoEngine())
  const draftDemo = async () => {
    const engine = await sharedDemo()
    onCleanup(() => engine.discardDashboardDraft(owner, 'sales'))
    return engine
  }

  test('are the draft run with the filter values, shaped as the saved dashboard; the saved one stays', async () => {
    const engine = await draftDemo()
    const saved = await sales(engine)
    const draft = withWidget(saved, 'open_pipeline', {
      title: 'Open deals',
      sql: 'select count(*) as value from models.deals where not is_closed [[and owner in {{owner}}]]',
      format: 'number',
    })
    expect(await engine.replaceDashboardDraft(owner, 'sales', draft)).toEqual({ ok: true })

    const view = await draftView(engine, { owner: ['Ada'] })
    expect(view.draft).toBe(true)
    expect(titleOf(view.dashboard, 'open_pipeline')).toBe('Open deals')
    const open = widgetOf(view, 'open_pipeline')
    expect(open.error).toBeNull()
    expect(open.filters).toEqual(['owner'])
    const [counted] = await engine
      .query(owner, "select count(*) as value from models.deals where not is_closed and owner in ('Ada')")
      .then((result) => result.rows)
    expect(open.result!.rows).toEqual([counted!])
    expect(view.widgets.map((w) => w.id)).toEqual(
      (await engine.dashboard(owner, 'sales')).widgets.map((w) => w.id),
    )

    const savedView = await engine.dashboard(owner, 'sales')
    expect(titleOf(savedView.dashboard, 'open_pipeline')).toBe('Open pipeline')
  })

  test("a widget whose settings don't fit its rows has the problem in its error, its rows kept", async () => {
    const engine = await draftDemo()
    const draft = withWidget(await sales(engine), 'monthly_revenue', { y: 'nope' })
    await engine.replaceDashboardDraft(owner, 'sales', draft)

    const monthly = widgetOf(await draftView(engine), 'monthly_revenue')
    expect(monthly.error).toStartWith('Column "nope" is not in the result')
    expect(monthly.result?.columns.length).toBeGreaterThan(0)
  })

  test('each widget lists the types its rows can draw, for the editor to offer', async () => {
    const engine = await draftDemo()
    const split = withWidget(await sales(engine), 'pipeline_by_stage', {
      sql: "select stage, owner, count(*) as deals from models.deals where not is_closed and owner in ('Ada Lovelace', 'Alan Turing') group by 1, 2",
      series: 'owner',
    })
    await engine.replaceDashboardDraft(owner, 'sales', split)

    const view = await draftView(engine)
    const typesOf = (id: string) => widgetOf(view, id).types
    expect(typesOf('pipeline_by_owner')).toEqual([
      'bar',
      'line',
      'area',
      'pie',
      'table',
      'funnel',
      'waterfall',
    ])
    expect(typesOf('pipeline_by_stage')).toEqual(['bar', 'line', 'area', 'table', 'pivot', 'cohort'])
    expect(typesOf('open_pipeline')).toEqual(['kpi'])
  })

  test('the types come with the saved dashboard too, before the draft starts', async () => {
    const engine = await draftDemo()
    const weekly = widgetOf(await draftView(engine), 'new_deals_by_week')
    expect(weekly.result!.rows.length).toBeGreaterThan(12)
    expect(weekly.types).toEqual(['bar', 'line', 'area', 'table', 'funnel', 'waterfall'])
  })

  test('the Behaviour settings change the rows on the next run: top N, then ignores filters', async () => {
    const engine = await draftDemo()
    const saved = await sales(engine)
    const resultOf = async (id: string, values?: FilterValues) =>
      widgetOf(await draftView(engine, values), id)
    await engine.replaceDashboardDraft(owner, 'sales', withWidget(saved, 'win_rate', { title: 'Any' }))
    const owners = (await resultOf('pipeline_by_owner')).result!.rows
    expect(owners.length).toBeGreaterThan(3)

    await engine.replaceDashboardDraft(owner, 'sales', withWidget(saved, 'pipeline_by_owner', { limit: 2 }))
    const capped = await resultOf('pipeline_by_owner')
    expect(capped.error).toBeNull()
    expect(capped.result!.rows.map((row) => row.owner)).toEqual([owners[0]!.owner, owners[1]!.owner, 'Other'])

    const ada: FilterValues = { owner: ['Ada'] }
    const filtered = (await resultOf('open_pipeline', ada)).result!.rows
    const all = (await resultOf('open_pipeline')).result!.rows
    expect(filtered).not.toEqual(all)
    await engine.replaceDashboardDraft(
      owner,
      'sales',
      withWidget(saved, 'open_pipeline', { ignoresFilters: true }),
    )
    const ignoring = await resultOf('open_pipeline', ada)
    expect(ignoring).toMatchObject({ ignoresFilters: true, filters: [] })
    expect(ignoring.result!.rows).toEqual(all)
  })

  test('without a draft, the saved dashboard answers, marked as no draft', async () => {
    const engine = await draftDemo()
    const view = await engine.dashboardDraft(owner, 'sales')
    expect(view.draft).toBe(false)
    expect(view.dashboard).toEqual(await sales(engine))
    expect(view.head).toBe((await historyOf(engine).head()) ?? null)
  })

  test('a definition of another dashboard, or not a dashboard at all, is refused and changes nothing', async () => {
    const engine = await draftDemo()
    const saved = await sales(engine)
    await expect(engine.replaceDashboardDraft(owner, 'sales', { ...saved, id: 'other' })).rejects.toThrow(
      'The draft of "sales" must keep its id; send it with id "sales"',
    )
    await expect(engine.replaceDashboardDraft(owner, 'sales', { id: 'sales', blocks: 3 })).rejects.toThrow(
      'title',
    )
    expect((await draftView(engine)).draft).toBe(false)
  })
})

describe('saving a draft', () => {
  test('writes it as one history entry, which undo takes back, and ends the draft', async () => {
    const engine = await demoEngine()
    const { head } = await engine.dashboard(owner, 'sales')
    const saved = await sales(engine)
    await engine.replaceDashboardDraft(owner, 'sales', withWidget(saved, 'win_rate', { title: 'A' }), {
      ifMatch: head ?? undefined,
    })
    await engine.replaceDashboardDraft(owner, 'sales', withWidget(saved, 'win_rate', { title: 'Close rate' }))

    const result = await engine.saveDashboardDraft(owner, 'sales')
    expect(result.saved).toBe(true)
    expect(titleOf(await sales(engine), 'win_rate')).toBe('Close rate')
    const entries = await engine.historyEntries(owner)
    expect(entries.map((entry) => entry.title)).toEqual(['Saved dashboard Sales pipeline', 'Initial project'])
    expect(result.saved && result.commit).toBe(entries[0]!.id)
    expect((await draftView(engine)).draft).toBe(false)

    await engine.undo(owner, { id: entries[0]!.id })
    expect(titleOf(await sales(engine), 'win_rate')).toBe('Win rate')
  })

  test('a save whose rebuild fails after the commit is answered as saved, ends the draft and logs the failure once', async () => {
    const { log, lines } = recordingLogger()
    const engine = await demoEngine({ log })
    await engine.saveDashboard(owner, {
      id: 'plain',
      title: 'Plain',
      blocks: [
        { id: 'total', title: 'Total', type: 'kpi', sql: 'select count(*) as value from models.deals' },
      ],
    })
    const saved = (await workspaceOf(engine).dashboard('plain'))!
    const draft = withWidget(saved, 'total', { title: 'Total deals' })
    await engine.replaceDashboardDraft(owner, 'plain', draft)
    const deals = join(workspaceOf(engine).root, 'models', 'deals.sql')
    await chmod(deals, 0o000)
    onCleanup(() => chmod(deals, 0o644))
    const logged = lines.length

    const result = await engine.saveDashboardDraft(owner, 'plain')

    expect(result.saved).toBe(true)
    await chmod(deals, 0o644)
    expect(titleOf((await workspaceOf(engine).dashboard('plain'))!, 'total')).toBe('Total deals')
    expect((await engine.dashboardDraft(owner, 'plain')).draft).toBe(false)
    const failures = lines.slice(logged).filter((line) => line.level === 'error')
    expect(failures).toEqual([
      { level: 'error', message: expect.stringContaining('Saved dashboard Plain, but rebuilding') },
    ])
  })

  test('a save after a colleague saved is refused, and the draft stays', async () => {
    const engine = await demoEngine()
    const { head } = await engine.dashboard(owner, 'sales')
    const draft = withWidget(await sales(engine), 'win_rate', { title: 'Close rate' })
    await engine.replaceDashboardDraft(owner, 'sales', draft, { ifMatch: head ?? undefined })
    await engine.renameDashboard(member, 'sales', 'Pipeline')

    await expect(engine.saveDashboardDraft(owner, 'sales')).rejects.toBeInstanceOf(StaleHead)
    expect((await sales(engine)).title).toBe('Pipeline')
    const view = await engine.dashboardDraft(owner, 'sales')
    expect(view.draft).toBe(true)
    expect(titleOf(view.dashboard, 'win_rate')).toBe('Close rate')
  })

  test('a draft started without If-Match is checked against the head it started at', async () => {
    const engine = await demoEngine()
    const { head } = await engine.dashboard(owner, 'sales')
    await engine.replaceDashboardDraft(
      owner,
      'sales',
      withWidget(await sales(engine), 'win_rate', { title: 'A' }),
    )
    expect((await engine.dashboardDraft(owner, 'sales')).head).toBe(head)
    await engine.renameDashboard(member, 'sales', 'Pipeline')

    await expect(engine.saveDashboardDraft(owner, 'sales')).rejects.toBeInstanceOf(StaleHead)
    expect((await sales(engine)).title).toBe('Pipeline')
  })

  test('a commit that lands as a draft starts is in the draft, since the head is read before the file, so its save never writes over it', async () => {
    const engine = await demoEngine()
    const lifecycle = engine['draftLifecycle']['options']
    const history = lifecycle.history
    let landing: (() => Promise<unknown>) | null = null
    lifecycle.history = {
      head: async () => {
        const commit = landing
        landing = null
        await commit?.()
        return history.head()
      },
    }

    landing = () => engine.renameDashboard(member, 'sales', 'Renamed while read')
    const view = await engine.dashboardDraft(owner, 'sales')
    const draft = withWidget(view.dashboard, 'win_rate', { title: 'Close rate' })
    await engine.replaceDashboardDraft(owner, 'sales', draft, { ifMatch: view.head ?? undefined })
    expect(await engine.saveDashboardDraft(owner, 'sales')).toMatchObject({ saved: true })
    expect((await sales(engine)).title).toBe('Renamed while read')

    landing = () => engine.renameDashboard(member, 'sales', 'Renamed while edited')
    await engine.editDashboardDraft(owner, 'sales', { kind: 'update', id: 'win_rate', set: { title: 'Won' } })
    expect(await engine.saveDashboardDraft(owner, 'sales')).toMatchObject({ saved: true })
    expect((await sales(engine)).title).toBe('Renamed while edited')
  })

  test('a draft whose query fails is not saved; the errors come back and the draft stays', async () => {
    const engine = await demoEngine()
    const draft = withWidget(await sales(engine), 'open_pipeline', { sql: 'select * from models.nope' })
    await engine.replaceDashboardDraft(owner, 'sales', draft)

    const result = await engine.saveDashboardDraft(owner, 'sales')
    expect(result.saved).toBe(false)
    expect(!result.saved && result.errors.map((error) => error.widget)).toEqual(['open_pipeline'])
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])
    expect((await engine.dashboardDraft(owner, 'sales')).draft).toBe(true)
  })

  test('without a draft there is nothing to save', async () => {
    const engine = await demoEngine()
    await expect(engine.saveDashboardDraft(owner, 'sales')).rejects.toThrow(
      'There is no draft of "sales" to save',
    )
  })
})

describe('discarding a draft', () => {
  test('drops it and leaves the saved dashboard as it was', async () => {
    const engine = await demoEngine()
    const saved = await sales(engine)
    await engine.replaceDashboardDraft(owner, 'sales', withWidget(saved, 'win_rate', { title: 'Close rate' }))

    expect(await engine.discardDashboardDraft(owner, 'sales')).toEqual({ ok: true })
    expect((await draftView(engine)).draft).toBe(false)
    expect(await sales(engine)).toEqual(saved)
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])
  })

  test("a draft outlives its dashboard's deletion and can still be discarded; without a draft the id must be known", async () => {
    const engine = await demoEngine()
    await engine.replaceDashboardDraft(
      owner,
      'sales',
      withWidget(await sales(engine), 'win_rate', { title: 'A' }),
    )
    await engine.deleteDashboard(member, 'sales')

    expect(await engine.discardDashboardDraft(owner, 'sales')).toEqual({ ok: true })
    await expect(engine.discardDashboardDraft(owner, 'sales')).rejects.toThrow('Unknown dashboard "sales"')
  })
})

describe('drafts per principal', () => {
  test("one person's draft is theirs: another sees the saved dashboard, and their discard leaves it", async () => {
    const engine = await demoEngine()
    const saved = await sales(engine)
    await engine.replaceDashboardDraft(owner, 'sales', withWidget(saved, 'win_rate', { title: 'Mine' }))
    await engine.replaceDashboardDraft(member, 'sales', withWidget(saved, 'win_rate', { title: 'Theirs' }))

    expect(titleOf((await engine.dashboardDraft(owner, 'sales')).dashboard, 'win_rate')).toBe('Mine')
    expect(titleOf((await engine.dashboardDraft(member, 'sales')).dashboard, 'win_rate')).toBe('Theirs')

    await engine.discardDashboardDraft(member, 'sales')
    expect(titleOf((await engine.dashboardDraft(owner, 'sales')).dashboard, 'win_rate')).toBe('Mine')
    expect((await engine.dashboardDraft(member, 'sales')).draft).toBe(false)
  })
})

describe("the agent's block edits on a draft", () => {
  test('start the draft from the saved dashboard and its head, and leave the saved one and history alone', async () => {
    const engine = await demoEngine()
    const saved = await sales(engine)
    const head = await historyOf(engine).head()

    const outcome = await engine.editDashboardDraft(owner, 'sales', {
      kind: 'update',
      id: 'monthly_revenue',
      set: { type: 'bar' },
    })

    expect(outcome).toEqual({
      applied: true,
      changed: ['monthly_revenue'],
      liveValues: [],
      unresolved: [],
      filters: [],
      title: 'Closed-won revenue by month',
    })
    const view = await engine.dashboardDraft(owner, 'sales')
    expect(view.draft).toBe(true)
    expect(view.head).toBe(head ?? null)
    expect(view.dashboard.blocks.find((block) => block.id === 'monthly_revenue')?.type).toBe('bar')
    expect(await sales(engine)).toEqual(saved)
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])
  })

  test('build on the draft the editor holds, and each one tells the editor, with its turn', async () => {
    const engine = await demoEngine()
    const events: unknown[] = []
    engine.on((event) => events.push(event))
    const draft = withWidget(await sales(engine), 'win_rate', { title: 'Close rate' })
    await engine.replaceDashboardDraft(owner, 'sales', draft)

    await engine.editDashboardDraft(owner, 'sales', { kind: 'remove', id: 'intro' }, { turnId: 't1' })

    const view = await engine.dashboardDraft(owner, 'sales')
    expect(titleOf(view.dashboard, 'win_rate')).toBe('Close rate')
    expect(view.dashboard.blocks.map((block) => block.id)).not.toContain('intro')
    expect(events).toContainEqual({
      type: 'draft-changed',
      dashboardId: 'sales',
      by: owner.subject.id,
      blocks: [],
      filters: [],
      turnId: 't1',
    })
  })

  test("are refused with the widget's error when its query fails, and the draft stays as it was", async () => {
    const engine = await demoEngine()
    await engine.editDashboardDraft(owner, 'sales', { kind: 'settings', title: 'Pipeline' })

    const outcome = await engine.editDashboardDraft(owner, 'sales', {
      kind: 'update',
      id: 'open_pipeline',
      set: { sql: 'select * from models.nope' },
    })

    expect(outcome.applied).toBe(false)
    expect(!outcome.applied && outcome.errors.map((error) => error.widget)).toEqual(['open_pipeline'])
    const view = await engine.dashboardDraft(owner, 'sales')
    expect(view.dashboard.title).toBe('Pipeline')
    expect(view.widgets.find((widget) => widget.id === 'open_pipeline')?.error).toBeNull()
  })

  test("run only the widgets they change: another widget's problem doesn't refuse them", async () => {
    const engine = await demoEngine()
    const broken = withWidget(await sales(engine), 'win_rate', { y: 'nope' })
    await engine.replaceDashboardDraft(owner, 'sales', broken)

    const outcome = await engine.editDashboardDraft(owner, 'sales', {
      kind: 'update',
      id: 'new_deals',
      set: { title: 'Deals opened' },
    })

    expect(outcome.applied).toBe(true)
  })

  test("a new filter leaves the draft's other filters as the editor set them, and names itself to the editor", async () => {
    const engine = await demoEngine()
    const events: unknown[] = []
    engine.on((event) => events.push(event))
    const saved = await sales(engine)
    const filters = saved.filters!.map((filter) =>
      filter.id === 'period' ? { ...filter, default: 'last_30_days' } : filter,
    )
    await engine.replaceDashboardDraft(owner, 'sales', { ...saved, filters })
    const stage = { id: 'stage', label: 'Stage', type: 'text' as const }

    const outcome = await engine.editDashboardDraft(
      owner,
      'sales',
      { kind: 'filter', filter: stage },
      { turnId: 't1' },
    )

    expect(outcome).toEqual({
      applied: true,
      changed: [],
      filters: ['stage'],
      title: 'Stage',
      liveValues: [],
      unresolved: [],
    })
    const view = await engine.dashboardDraft(owner, 'sales')
    expect(view.dashboard.filters).toEqual([...filters, stage])
    expect(events).toContainEqual({
      type: 'draft-changed',
      dashboardId: 'sales',
      by: owner.subject.id,
      blocks: [],
      filters: ['stage'],
      turnId: 't1',
    })
  })

  test('are refused when what they leave is not a block, before anything runs', async () => {
    const engine = await demoEngine()
    await expect(
      engine.editDashboardDraft(owner, 'sales', { kind: 'update', id: 'win_rate', set: { type: 'gauge' } }),
    ).rejects.toThrow('The draft of "sales" would not be a dashboard')
    expect((await draftView(engine)).draft).toBe(false)
  })
})
