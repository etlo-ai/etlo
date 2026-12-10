import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Authenticator } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import {
  anyoneAs,
  cleanup,
  demoEngine,
  historyOf,
  metaOf,
  onceForAllTests,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import type { BlockDef, DashboardDef, TextBlockDef } from '../shared/types.ts'
import { normalizeBlocks } from '../workspace/dashboard-file.ts'
import { w } from './dashboards-fixtures.ts'
import { valueChanges } from './value-changes.ts'

afterEach(cleanup)

const sharedDemo = onceForAllTests(() => demoEngine())

const text = (id: string, markdown: string, extra: Partial<TextBlockDef> = {}): TextBlockDef => ({
  id,
  type: 'text',
  markdown,
  ...extra,
})
async function request(engine: Engine, method: string, path: string, body?: unknown, as?: Authenticator) {
  const server = serveTestEngine(engine, 't', as)
  const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
    method,
    headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json()) as Record<string, unknown> }
}
const sizes = (blocks: BlockDef[]) =>
  blocks.map((block) =>
    block.type === 'text' ? [block.id, block.width] : [block.id, block.width, block.height],
  )

describe('block normalization', () => {
  test('blocks keep their order; defaults fill in and invalid sizes fall back to them', () => {
    const { blocks } = normalizeBlocks({
      id: 'd',
      title: 'D',
      blocks: [
        text('intro', 'Hello'),
        w('k', 'kpi'),
        w('pie', 'pie', { width: 'wide' as never, height: 'huge' as never }),
        w('bar', 'bar', { width: 'full', height: 'tall' }),
        text('note', 'Aside', { width: 'half' }),
        w('table', 'table'),
        w('pivot', 'pivot'),
        w('funnel', 'funnel'),
        w('bridge', 'waterfall'),
      ],
    })
    expect(sizes(blocks)).toEqual([
      ['intro', 'full'],
      ['k', 'quarter', 'short'],
      ['pie', 'third', 'medium'],
      ['bar', 'full', 'tall'],
      ['note', 'half'],
      ['table', 'full', 'tall'],
      ['pivot', 'full', 'tall'],
      ['funnel', 'half', 'medium'],
      ['bridge', 'half', 'medium'],
    ])
  })

  test('saveDashboard stores normalized blocks and computes only the query blocks', async () => {
    const engine = await demoEngine()
    const result = await engine.saveDashboard(owner, {
      id: 'mini',
      title: 'Mini',
      blocks: [text('heading', '## KPIs'), w('a', 'kpi'), w('b', 'kpi', { width: 'half' })],
    })
    expect(result.result).toEqual({
      saved: true,
      dashboard: 'mini',
      blocks: 3,
      liveValues: [],
      unresolved: [],
    })
    const file = JSON.parse(
      await readFile(join(workspaceOf(engine).root, 'dashboards', 'mini.json'), 'utf8'),
    ) as DashboardDef
    expect(sizes(file.blocks)).toEqual([
      ['heading', 'full'],
      ['a', 'quarter', 'short'],
      ['b', 'half', 'short'],
    ])
    const view = await engine.dashboard(owner, 'mini')
    expect(view.widgets.map((widget) => widget.id)).toEqual(['a', 'b'])
  })

  test('saving rejects duplicate ids across text and widgets, and empty text blocks', async () => {
    const engine = await demoEngine()
    const result = await engine.saveDashboard(owner, {
      id: 'd',
      title: 'D',
      blocks: [text('a', '## A'), w('a', 'kpi'), text('blank', '  \n')],
    })
    expect(result.result).toEqual({
      saved: false,
      errors: [
        { widget: 'a', error: expect.stringContaining('Duplicate block id') },
        { widget: 'blank', error: expect.stringContaining('no markdown') },
      ],
    })
  })
})

describe('an unreadable dashboard', () => {
  async function engineWithUnreadableFile() {
    const engine = await demoEngine()
    const margin = { ...w('margin', 'kpi'), format: 'decimal' }
    await writeFile(
      join(workspaceOf(engine).root, 'dashboards', 'margins.json'),
      JSON.stringify({ id: 'margins', title: 'Margins', blocks: [margin] }),
    )
    return engine
  }
  const problem = expect.stringContaining('dashboards/margins.json is not a dashboard')

  test('is listed in the overview under its file name with its problem, after the dashboards', async () => {
    const engine = await engineWithUnreadableFile()
    const overview = await engine.overview(owner)
    expect(overview.dashboards).toEqual([
      { id: 'sales', title: 'Sales pipeline', sources: ['demo'], problem: null },
      { id: 'margins', title: 'margins', sources: [], problem },
    ])
  })

  test('answers its problem when it is opened, while the other dashboards open and recompute', async () => {
    const engine = await engineWithUnreadableFile()

    expect(await request(engine, 'GET', '/api/dashboards/margins')).toEqual({
      status: 400,
      body: { error: problem },
    })
    await engine.refresh()
    const sales = await engine.dashboard(owner, 'sales')
    expect(sales.widgets.length).toBeGreaterThan(0)
    expect(sales.widgets.filter((widget) => widget.error)).toEqual([])
  })

  test('is deleted under its file name as one history entry, which is the way out of it in the app', async () => {
    const engine = await engineWithUnreadableFile()

    const removed = await engine.deleteDashboard(owner, 'margins')
    expect(existsSync(join(workspaceOf(engine).root, 'dashboards', 'margins.json'))).toBe(false)
    const [latest] = await engine.historyEntries(owner)
    expect(latest).toMatchObject({ id: removed.commit, title: 'Removed dashboard margins' })
    expect((await engine.overview(owner)).dashboards.map((dashboard) => dashboard.id)).toEqual(['sales'])
  })

  test('is never written over by a change to a dashboard of its name that another file holds', async () => {
    const engine = await engineWithUnreadableFile()
    const dashboards = join(workspaceOf(engine).root, 'dashboards')
    const unreadable = await readFile(join(dashboards, 'margins.json'), 'utf8')
    await writeFile(
      join(dashboards, 'archive.json'),
      JSON.stringify({ id: 'margins', title: 'Margins', blocks: [text('note', 'Old')] }),
    )

    await expect(engine.renameDashboard(owner, 'margins', 'Renamed')).rejects.toThrow(
      'dashboards/margins.json is not a dashboard',
    )
    await expect(engine.editTextBlock(owner, 'margins', 'note', { markdown: 'New' })).rejects.toThrow(
      'dashboards/margins.json is not a dashboard',
    )
    expect(await readFile(join(dashboards, 'margins.json'), 'utf8')).toBe(unreadable)
  })

  test('is repaired by a save of the dashboard, which writes over it', async () => {
    const engine = await engineWithUnreadableFile()
    const repaired = { id: 'margins', title: 'Margins', blocks: [text('note', 'Fixed')] }

    const saved = await engine.saveDashboard(owner, repaired)

    expect(saved.result).toMatchObject({ saved: true })
    expect(await workspaceOf(engine).dashboard('margins')).toMatchObject({ title: 'Margins' })
  })
})

describe("the demo dashboard's summary", () => {
  const summaryAsWritten = onceForAllTests(async () => {
    const engine = await demoEngine()
    const { dashboard } = await engine.dashboard(owner, 'sales')
    const [summary] = dashboard.blocks
    const saved = await engine.saveDashboard(owner, { ...dashboard, id: 'sales_summary' })
    return { summary, result: saved.result }
  })

  test('opens the dashboard with at most two sentences under its heading', async () => {
    const { summary } = await summaryAsWritten()

    expect(summary).toMatchObject({ type: 'text' })
    const prose = (summary as TextBlockDef).markdown.replace(/^#.*\n+/, '').replaceAll(/\{\{[^}]*\}\}/g, 'x')
    expect(prose.split(/[.!?](?:\s|$)/).filter((part) => part.trim() !== '').length).toBeLessThanOrEqual(2)
  })

  test("reads a value, a change with its comparison period and the period, each from the dashboard's own widgets and filters, with a value on the demo's data", async () => {
    const { summary, result } = await summaryAsWritten()

    expect(result).toMatchObject({ saved: true, unresolved: [] })
    const read = (result as { liveValues: { block: string; state: string }[] }).liveValues.filter(
      (liveValue) => liveValue.block === summary!.id,
    )
    expect(new Set(read.map((liveValue) => liveValue.state))).toEqual(
      new Set(['value', 'change', 'comparison', 'filter']),
    )
  })
})

describe('text block endpoint', () => {
  const put = (engine: Engine, id: string, blockId: string, body: unknown) =>
    request(engine, 'PUT', `/api/dashboards/${id}/blocks/${blockId}`, body)

  test('replaces the markdown as one history entry after the hand edits, and can be undone', async () => {
    const engine = await demoEngine()
    const events: string[] = []
    engine.on((event) => events.push(event.type))
    const before = (await engine.dashboard(owner, 'sales')).dashboard
    const notes = join(workspaceOf(engine).root, 'dashboards', 'notes.json')
    await writeFile(notes, JSON.stringify({ id: 'notes', title: 'Notes', blocks: [text('n', 'Notes')] }))

    const { status, body } = await put(engine, 'sales', 'intro', { markdown: '## Edited\n\nBy hand.' })
    expect(status).toBe(200)
    expect(typeof body.commit).toBe('string')
    expect(events).toEqual(['project-changed'])
    const saved = (await engine.dashboard(owner, 'sales')).dashboard
    expect(saved.blocks[0]).toEqual(text('intro', '## Edited\n\nBy hand.', { width: 'full' }))
    expect(saved.blocks.slice(1)).toEqual(before.blocks.slice(1))
    const file = JSON.parse(
      await readFile(join(workspaceOf(engine).root, 'dashboards', 'sales.json'), 'utf8'),
    )
    expect((file as DashboardDef).blocks[0]).toMatchObject({ markdown: '## Edited\n\nBy hand.' })

    const titles = (await engine.historyEntries(owner)).map((entry) => entry.title)
    expect(titles.slice(0, 2)).toEqual(['Edited text: Sales pipeline', 'Initial project'])
    expect(await historyOf(engine).changedPaths(body.commit as string)).toEqual(['dashboards/sales.json'])
    await engine.undo(owner, { id: body.commit as string })
    expect((await engine.dashboard(owner, 'sales')).dashboard.blocks[0]).toEqual(before.blocks[0])
    expect((await engine.dashboard(owner, 'notes')).dashboard.title).toBe('Notes')
  })

  test('rejects a widget, a blank string, an unknown block and an unknown dashboard', async () => {
    const engine = await sharedDemo()
    const error = async (blockId: string, body: unknown) =>
      (await put(engine, 'sales', blockId, body)).body.error

    expect(await error('open_pipeline', { markdown: 'x' })).toBe(
      '"open_pipeline" is a widget; ask the agent to change widgets',
    )
    expect(await error('intro', { markdown: '  \n' })).toBe('markdown must be a non-empty string')
    expect(await error('intro', { markdown: 3 })).toContain('markdown: Invalid input: expected string')
    expect(await error('intro', 'text')).toContain('expected object, received string')
    expect(await error('nope', { markdown: 'x' })).toBe('Unknown block "nope"')
    expect(await put(engine, 'missing', 'intro', { markdown: 'x' })).toEqual({
      status: 400,
      body: { error: 'Unknown dashboard "missing"; the project\'s dashboards are sales' },
    })
    const titles = (await engine.historyEntries(owner)).map((entry) => entry.title)
    expect(titles).not.toContain('Edited text: Sales pipeline')
  })
})

describe('rename and delete endpoints', () => {
  const rename = (engine: Engine, id: string, title: unknown, as?: Authenticator) =>
    request(engine, 'PUT', `/api/dashboards/${id}/title`, { title }, as)
  const remove = (engine: Engine, id: string, as?: Authenticator) =>
    request(engine, 'DELETE', `/api/dashboards/${id}`, undefined, as)
  const salesFile = (engine: Engine) => join(workspaceOf(engine).root, 'dashboards', 'sales.json')

  test('a rename changes only the title, trimmed, as one history entry that can be undone', async () => {
    const engine = await demoEngine()
    const before = (await engine.dashboard(owner, 'sales')).dashboard

    const { status, body } = await rename(engine, 'sales', '  Pipeline  ')
    expect(status).toBe(200)
    expect(typeof body.commit).toBe('string')
    const file = JSON.parse(await readFile(salesFile(engine), 'utf8')) as DashboardDef
    expect(file).toEqual({ ...before, title: 'Pipeline' })
    expect((await workspaceOf(engine).dashboards()).map((d) => d.id)).toEqual(['sales'])
    const [latest] = await engine.historyEntries(owner)
    expect(latest!.title).toBe('Renamed dashboard: Sales pipeline → Pipeline')
    expect(await historyOf(engine).changedPaths(body.commit as string)).toEqual(['dashboards/sales.json'])

    await engine.undo(owner, { id: body.commit as string })
    expect((await engine.dashboard(owner, 'sales')).dashboard.title).toBe('Sales pipeline')
  })

  test('a rename refuses a blank title, a line break and an unknown dashboard, and saves nothing', async () => {
    const engine = await sharedDemo()
    const error = async (id: string, title: unknown) => (await rename(engine, id, title)).body.error

    expect(await error('sales', '   ')).toBe('A dashboard needs a title; type one, or keep "Sales pipeline"')
    expect(await error('sales', 'Two\nlines')).toBe('A dashboard title is one line; remove the line breaks')
    expect(await error('sales', 3)).toContain('title: Invalid input: expected string')
    expect(await error('missing', 'X')).toBe(
      'Unknown dashboard "missing"; the project\'s dashboards are sales',
    )
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])
  })

  test('a delete removes the file as one history entry, and undo brings it back', async () => {
    const engine = await demoEngine()
    const events: string[] = []
    engine.on((event) => events.push(event.type))

    const { status, body } = await remove(engine, 'sales')
    expect(status).toBe(200)
    expect(typeof body.commit).toBe('string')
    expect(events).toEqual(['project-changed'])
    expect(existsSync(salesFile(engine))).toBe(false)
    const [latest] = await engine.historyEntries(owner)
    expect(latest!.title).toBe('Removed dashboard Sales pipeline')
    expect(await remove(engine, 'sales')).toEqual({
      status: 400,
      body: { error: 'Unknown dashboard "sales"; the project has no dashboards yet' },
    })

    await engine.undo(owner, { id: body.commit as string })
    expect((await engine.dashboard(owner, 'sales')).dashboard.title).toBe('Sales pipeline')
  })

  test('a viewer may do neither', async () => {
    const engine = await sharedDemo()
    const asViewer = anyoneAs(viewer)
    expect((await rename(engine, 'sales', 'Mine', asViewer)).status).toBe(403)
    expect((await remove(engine, 'sales', asViewer)).status).toBe(403)
    expect(existsSync(salesFile(engine))).toBe(true)
    await expect(engine.renameDashboard(viewer, 'sales', 'Mine')).rejects.toThrow()
    await expect(engine.deleteDashboard(viewer, 'sales')).rejects.toThrow()
  })
})

describe('widget SQL endpoint', () => {
  async function get(engine: Engine, id: string, query: string) {
    const server = serveTestEngine(engine)
    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/${id}/sql?${query}`, {
      headers: { authorization: 'Bearer t' },
    })
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }

  test("returns the widget's SQL with the default period inlined and the optional owner block dropped", async () => {
    const engine = await sharedDemo()
    const { status, body } = await get(engine, 'sales', 'widget=new_deals')
    expect(status).toBe(200)
    expect(body.filters).toEqual(['owner', 'period'])
    expect(body.sql).toMatch(
      /FROM models\."deals" WHERE "created_at" >= local_day_start\("created_at", '\d{4}-\d{2}-\d{2}'\) AND "created_at" < local_day_start\("created_at", '\d{4}-\d{2}-\d{2}'\)/,
    )
    const stated = await demoEngine({ clock: () => new Date('2026-10-23T12:00:00Z') })
    const direct = await stated.widgetSql(owner, 'sales', 'new_deals')
    expect(direct.sql).toContain(
      `"created_at" >= local_day_start("created_at", '2026-07-26') AND "created_at" < local_day_start("created_at", '2026-10-24')`,
    )
  })

  test('an owner list becomes an IN list of quoted literals', async () => {
    const engine = await sharedDemo()
    const filters = encodeURIComponent(JSON.stringify({ owner: ['Ada', "O'Brien"], period: 'all_time' }))
    const { body } = await get(engine, 'sales', `widget=new_deals&filters=${filters}`)
    expect(body.sql).toContain(`WHERE "owner" IN ('Ada', 'O''Brien')`)
    const direct = await engine.widgetSql(owner, 'sales', 'open_pipeline', { owner: ['Ada'] })
    expect(direct).toEqual({
      sql: "select sum(amount) as value from models.deals where not is_closed and owner IN ('Ada')",
      filters: ['owner'],
    })
  })

  test('a text block or unknown id says to pick a widget of this dashboard', async () => {
    const engine = await sharedDemo()
    const { status, body } = await get(engine, 'sales', 'widget=intro')
    expect(status).toBe(400)
    expect(body.error).toMatch(/^Unknown widget "intro"; pick a widget of this dashboard: open_pipeline, /)
    expect((await get(engine, 'sales', '')).body.error).toMatch(
      /^Add \?widget=<id> to the URL; this dashboard's widgets are: open_pipeline, /,
    )
    await expect(engine.widgetSql(owner, 'sales', 'new_deals', { period: 'soon' })).rejects.toThrow(
      'Filter "period"',
    )
  })
})

describe('AST widget dependencies and value-change cause attribution', () => {
  test('a CTE shadowing a source schema neither invalidates widget cache nor misattributes a sync cause', async () => {
    const engine = await demoEngine({ allowInconsistentState: true })
    const shadowDashboard = (value: number): DashboardDef => ({
      id: 'shadow',
      title: 'Shadow',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'all_time' }],
      blocks: [
        {
          id: 'kpi',
          title: 'Shadow KPI',
          type: 'kpi',
          sql: `with demo as (select ${value} as deal, date '2026-01-15' as created_at) select demo.deal as value from demo where {{period: created_at}}`,
        },
      ],
    })
    await engine.saveDashboard(owner, shadowDashboard(1))
    const initial = await engine.dashboard(owner, 'shadow')
    expect(initial.widgets[0]?.dependencies).toEqual([])

    const beforeTaken = await engine['dashboardRuntime'].snapshot()
    if (beforeTaken.kind !== 'taken') throw new Error('expected snapshot')

    metaOf(engine).tables.recordTable('demo.deal', 'changed-fingerprint', 999, [])
    const afterSync = await engine.dashboard(owner, 'shadow')
    expect(afterSync.widgets[0]?.cached).toBe(true)

    await engine.saveDashboard(owner, shadowDashboard(2))
    const afterTaken = await engine['dashboardRuntime'].snapshot()
    if (afterTaken.kind !== 'taken') throw new Error('expected snapshot')

    const diff = valueChanges(
      beforeTaken.snapshot,
      afterTaken.snapshot,
      { models: new Set(), dashboards: new Set(['shadow']) },
      10,
    )
    const change = diff.changed.find((item) => item.dashboard.id === 'shadow' && item.widget.id === 'kpi')
    expect(change).toBeDefined()
    expect(change?.alsoMovedBy).toBeUndefined()
  })
})
