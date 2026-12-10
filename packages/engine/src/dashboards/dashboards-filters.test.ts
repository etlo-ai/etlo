import { afterEach, describe, expect, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../engine.ts'
import { cleanup, demoEngine, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import type { DashboardDef, WidgetDef } from '../shared/types.ts'
import { w } from './dashboards-fixtures.ts'

afterEach(cleanup)

describe('dashboard filters', () => {
  test('the demo dashboard filters by owner and period', async () => {
    const engine = await demoEngine()
    const options = await engine.filterOptions(owner, 'sales')
    expect(options.owner!.error).toBeNull()
    const owners = options.owner!.options.map((o) => o.value)
    expect(owners.length).toBeGreaterThan(2)

    const value = (view: Awaited<ReturnType<Engine['dashboard']>>, id: string) =>
      view.widgets.find((widget) => widget.id === id)!.result!.rows[0]!.value as number
    const all = await engine.dashboard(owner, 'sales')
    for (const widget of all.widgets) expect(widget.error).toBeNull()
    const one = await engine.dashboard(owner, 'sales', { owner: [owners[0]!] })
    expect(value(one, 'open_pipeline')).toBeLessThan(value(all, 'open_pipeline'))
    expect(one.widgets.find((widget) => widget.id === 'open_pipeline')!.filters).toEqual(['owner'])

    const everything = await engine.dashboard(owner, 'sales', { period: 'all_time' })
    expect(value(everything, 'new_deals')).toBeGreaterThan(value(all, 'new_deals'))
    expect(everything.widgets.find((widget) => widget.id === 'open_pipeline')!.cached).toBe(true)
    expect(everything.filterProblems).toEqual({})
  })

  test('a value that is no period fails only the widgets that read it, and the view says what is wrong with that filter', async () => {
    const engine = await demoEngine()
    const view = await engine.dashboard(owner, 'sales', { period: 'last_365_days' })
    const problem = `Filter "period": "last_365_days" isn't a date preset`
    expect(view.filterProblems).toEqual({ period: expect.stringContaining(problem) })
    const widget = (id: string) => view.widgets.find((candidate) => candidate.id === id)!
    expect(widget('open_pipeline').error).toBeNull()
    expect(widget('open_pipeline').result!.rows[0]!.value).toBeGreaterThan(0)
    expect(widget('new_deals').error).toContain(problem)
  })

  test('a default in the file that is no period fails only the widgets that read it, and the view names the filter', async () => {
    const engine = await demoEngine()
    const file = join(workspaceOf(engine).root, 'dashboards', 'sales.json')
    const sales = await readFile(file, 'utf8')
    await writeFile(file, sales.replace('"default": "last_90_days"', '"default": "last_365_days"'))
    const view = await engine.dashboard(owner, 'sales')
    const problem = `Filter "period": "last_365_days" isn't a date preset`
    expect(view.filterProblems).toEqual({ period: expect.stringContaining(problem) })
    expect(view.widgets.find((widget) => widget.id === 'open_pipeline')!.error).toBeNull()
    expect(view.widgets.find((widget) => widget.id === 'new_deals')!.error).toContain(problem)
    const fixed = await engine.dashboard(owner, 'sales', { period: 'last_30_days' })
    expect(fixed.filterProblems).toEqual({})
    expect(fixed.widgets.find((widget) => widget.id === 'new_deals')!.error).toBeNull()
  })

  test('a widget result carries the comparison period its SQL used', async () => {
    const engine = await demoEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'c',
      title: 'C',
      filters: [{ id: 'period', label: 'Period', type: 'date_range', default: '2026-01-01..2026-03-31' }],
      blocks: [
        w('won', 'kpi', {
          sql: 'select sum(amount) filter (where {{period: closed_at}}) as value, sum(amount) filter (where {{period.year_ago: closed_at}}) as previous from models.deals where is_won',
        }),
        w('deals', 'kpi', { sql: 'select count(*) as value from models.deals' }),
      ],
    })
    expect(saved.result).toMatchObject({ saved: true })

    const view = await engine.dashboard(owner, 'c')
    const won = view.widgets.find((widget) => widget.id === 'won')!
    expect(won.error).toBeNull()
    expect(won.comparison).toEqual({ kind: 'year_ago', from: '2025-01-01', to: '2025-04-01' })
    expect(view.widgets.find((widget) => widget.id === 'deals')!.comparison).toBeNull()

    const everything = await engine.dashboard(owner, 'c', { period: 'all_time' })
    const wonEver = everything.widgets.find((widget) => widget.id === 'won')!
    expect(wonEver.result!.rows[0]!.previous).toBeNull()
    expect(wonEver.comparison).toEqual({ kind: 'year_ago', from: null, to: null })

    const again = await engine.dashboard(owner, 'c')
    expect(again.widgets.find((widget) => widget.id === 'won')).toMatchObject({
      cached: true,
      comparison: { kind: 'year_ago', from: '2025-01-01', to: '2025-04-01' },
    })

    const sql = await engine.widgetSql(owner, 'c', 'won')
    expect(sql.sql).toContain("closed_at >= local_day_start(closed_at, '2025-01-01')")
  })

  test('results for other filter values are cached separately from the defaults', async () => {
    const engine = await demoEngine()
    const dealOwner = (await engine.filterOptions(owner, 'sales')).owner!.options[0]!.value
    const first = await engine.dashboard(owner, 'sales', { owner: [dealOwner] })
    expect(first.widgets.find((widget) => widget.id === 'open_pipeline')!.cached).toBe(false)
    const again = await engine.dashboard(owner, 'sales', { owner: [dealOwner] })
    expect(again.widgets.every((widget) => widget.cached)).toBe(true)
    expect((await engine.dashboard(owner, 'sales')).widgets.every((widget) => widget.cached)).toBe(true)
  })

  test('a widget bucketed by the grain reports the grain it ran with; weeks start on Monday', async () => {
    const engine = await demoEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'g',
      title: 'G',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'month' }],
      blocks: [
        w('by_bucket', 'bar', {
          x: 'bucket',
          y: 'deals',
          sql: 'select {{grain: closed_at}} as bucket, count(*) as deals from models.deals where closed_at is not null group by 1 order by 1',
        }),
        w('total', 'kpi', { sql: 'select count(*) as value from models.deals' }),
      ],
    })
    expect(saved.result.saved).toBe(true)

    const byDefault = await engine.dashboard(owner, 'g')
    const [byBucket, total] = byDefault.widgets
    expect(byBucket!.error).toBeNull()
    expect(byBucket!.grain).toBe('month')
    expect(byBucket!.grainFilter).toBe('grain')
    expect(byBucket!.grainColumn).toBe('closed_at')
    expect(byBucket!.filters).toEqual(['grain'])
    expect(total!.grain).toBeNull()
    expect(total!.grainFilter).toBeNull()
    expect(total!.grainColumn).toBeNull()

    const byWeek = await engine.dashboard(owner, 'g', { grain: 'week' })
    const weekly = byWeek.widgets[0]!
    expect(weekly.grain).toBe('week')
    expect(weekly.grainFilter).toBe('grain')
    expect(weekly.cached).toBe(false)
    const cachedWeek = (await engine.dashboard(owner, 'g', { grain: 'week' })).widgets[0]!
    expect(cachedWeek.cached).toBe(true)
    expect(cachedWeek.grainFilter).toBe('grain')
    expect(cachedWeek.grainColumn).toBe('closed_at')
    expect(weekly.result!.rows.length).toBeGreaterThan(byBucket!.result!.rows.length)
    const mondays = weekly.result!.rows.map((row) => new Date(`${String(row.bucket).slice(0, 10)}T00:00:00Z`))
    expect(mondays.every((day) => day.getUTCDay() === 1)).toBe(true)
    expect(byWeek.widgets[1]!.cached).toBe(true)

    const hourly = await engine.dashboard(owner, 'g', { grain: 'hour' })
    expect(hourly.filterProblems).toEqual({
      grain: expect.stringContaining(`Filter "grain": "hour" isn't a grain`),
    })
    expect(hourly.widgets[0]!.error).toContain('Filter "grain"')
    const noDefault = await engine.saveDashboard(owner, {
      id: 'g2',
      title: 'G2',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain' }],
      blocks: [],
    })
    expect(noDefault.result).toEqual({
      saved: false,
      errors: [{ error: 'Filter "grain": needs a default grain: day, week, month, quarter, year or auto' }],
    })
  })

  test('an auto grain follows the period, reports what it resolved to and caches by it', async () => {
    const engine = await demoEngine()
    const saved = await engine.saveDashboard(owner, {
      id: 'auto',
      title: 'Auto',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'auto' },
      ],
      blocks: [
        w('by_bucket', 'bar', {
          x: 'bucket',
          y: 'deals',
          sql: 'select {{grain: closed_at}} as bucket, count(*) as deals from models.deals where closed_at is not null group by 1 order by 1',
        }),
      ],
    })
    expect(saved.result.saved).toBe(true)

    const byDefault = (await engine.dashboard(owner, 'auto')).widgets[0]!
    expect(byDefault.error).toBeNull()
    expect(byDefault.grain).toBe('day')
    expect(byDefault.filters).toEqual(['grain', 'period'])

    const yearly = (await engine.dashboard(owner, 'auto', { period: 'all_time' })).widgets[0]!
    expect(yearly.grain).toBe('year')
    expect(yearly.cached).toBe(false)
    expect(yearly.result!.rows.length).toBeLessThan(byDefault.result!.rows.length)

    const weekly = (await engine.dashboard(owner, 'auto', { period: 'last_90_days' })).widgets[0]!
    expect(weekly.grain).toBe('week')
    expect(weekly.cached).toBe(false)
    const alsoWeekly = (await engine.dashboard(owner, 'auto', { period: 'last_quarter' })).widgets[0]!
    expect(alsoWeekly.grain).toBe('week')
    expect(alsoWeekly.cached).toBe(true)
    expect((await engine.dashboard(owner, 'auto', { period: 'this_month' })).widgets[0]!.cached).toBe(true)

    const { sql } = await engine.widgetSql(owner, 'auto', 'by_bucket', { period: 'last_12_months' })
    expect(sql).toContain("date_trunc('month', local_time(closed_at))")
  })

  test('a grain among several date filters is saved only with follows naming a date filter', async () => {
    const engine = await demoEngine()
    const period = { id: 'period', label: 'Period', type: 'date_range' as const, default: 'last_30_days' }
    const compare = { id: 'compare', label: 'Compare', type: 'date_range' as const, default: 'last_year' }
    const grain = { id: 'grain', label: 'Grain', type: 'grain' as const, default: 'auto' }
    const chart = w('by_bucket', 'bar', {
      x: 'bucket',
      y: 'deals',
      sql: 'select {{grain: closed_at}} as bucket, count(*) as deals from models.deals group by 1 order by 1',
    })
    const save = (filters: DashboardDef['filters']) =>
      engine.saveDashboard(owner, { id: 'f', title: 'F', filters, blocks: [chart] })

    expect((await save([period, compare, grain])).result).toEqual({
      saved: false,
      errors: [
        {
          error:
            'Filter "grain": with several date_range filters (period, compare), follows must name the one the auto grain resolves from',
        },
      ],
    })
    expect((await save([period, { ...grain, follows: 'period' }])).result.saved).toBe(true)
    expect((await save([period, compare, { ...grain, follows: 'compare' }])).result.saved).toBe(true)
    expect((await engine.dashboard(owner, 'f')).widgets[0]!.grain).toBe('month')
    expect((await save([period, compare, { ...grain, follows: 'nope' }])).result).toEqual({
      saved: false,
      errors: [
        {
          error:
            'Filter "grain": follows must name a date_range filter of this dashboard; there is no filter "nope"',
        },
      ],
    })
  })

  test('a widget whose optional block is dropped runs even when a date filter in that block has a default edited by hand into nonsense', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'hand',
      title: 'Hand',
      filters: [
        { id: 'tag', label: 'Tag', type: 'text' },
        { id: 'period', label: 'Period', type: 'date_range', default: 'yesterday-ish' },
      ],
      blocks: [
        w('one', 'kpi', { sql: "select 1 as value where true [[AND 'x' = {{tag}} AND {{period: d}}]]" }),
      ],
    })

    const view = await engine.dashboard(owner, 'hand')

    expect(view.widgets.map((widget) => [widget.id, widget.error])).toEqual([['one', null]])
  })

  test('a widget whose optional block is dropped runs even when a grain filter in that block was edited by hand into one no save accepts, and the project refreshes', async () => {
    const engine = await openTestEngine()
    const dated = (id: string) => ({ id, label: id, type: 'date_range' as const, default: 'last_30_days' })
    const byHand = (id: string, grain: { default: string }): DashboardDef => ({
      id,
      title: id,
      filters: [
        { id: 'tag', label: 'Tag', type: 'text' },
        dated('period'),
        dated('compare'),
        { id: 'grain', label: 'Grain', type: 'grain', ...grain },
      ],
      blocks: [
        w('one', 'kpi', {
          sql: "select 1 as value where true [[AND 'x' = {{tag}} AND 'month' = {{grain}}]]",
        }),
        w('two', 'kpi'),
      ],
    })
    await workspaceOf(engine).saveDashboard(byHand('unfollowed', { default: 'auto' }))
    await workspaceOf(engine).saveDashboard(byHand('weekly', { default: 'weekly' }))
    await workspaceOf(engine).saveDashboard({ id: 'fine', title: 'Fine', blocks: [w('three', 'kpi')] })

    await engine.refresh()

    const errors = async (id: string) =>
      (await engine.dashboard(owner, id)).widgets.map((widget) => [widget.id, widget.error])
    expect(await errors('unfollowed')).toEqual([
      ['one', null],
      ['two', null],
    ])
    expect(await errors('weekly')).toEqual([
      ['one', null],
      ['two', null],
    ])
    expect(await errors('fine')).toEqual([['three', null]])
  })

  test('a widget that ignores the filters runs on their defaults, references none and keeps one cache entry', async () => {
    let now = new Date()
    const engine = await demoEngine({ clock: () => now })
    const saved = await engine.saveDashboard(owner, {
      id: 'totals',
      title: 'Totals',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'last_90_days' },
        {
          id: 'owner',
          label: 'Owner',
          type: 'select',
          multiple: true,
          options: 'select distinct owner from models.deals',
        },
      ],
      blocks: [
        w('won', 'kpi', {
          sql: 'select count(*) as value from models.deals where is_won and {{period: closed_at}} [[and owner in {{owner}}]]',
        }),
        w('won_on_defaults', 'kpi', {
          ignoresFilters: true,
          sql: 'select count(*) as value from models.deals where is_won and {{period: closed_at}} [[and owner in {{owner}}]]',
        }),
      ],
    })
    expect(saved.result.saved).toBe(true)
    const find = (view: Awaited<ReturnType<Engine['dashboard']>>, id: string) =>
      view.widgets.find((widget) => widget.id === id)!
    const defaults = await engine.dashboard(owner, 'totals')
    expect(find(defaults, 'won').result!.rows[0]!.value).toBe(
      find(defaults, 'won_on_defaults').result!.rows[0]!.value,
    )
    expect(find(defaults, 'won').ignoresFilters).toBe(false)
    expect(find(defaults, 'won_on_defaults')).toMatchObject({
      ignoresFilters: true,
      filters: [],
      cached: true,
    })

    const dealOwner = (await engine.filterOptions(owner, 'totals')).owner!.options[0]!.value
    const narrowed = await engine.dashboard(owner, 'totals', { period: 'all_time', owner: [dealOwner] })
    expect(find(narrowed, 'won').result!.rows[0]!.value).not.toBe(
      find(defaults, 'won').result!.rows[0]!.value,
    )
    expect(find(narrowed, 'won').cached).toBe(false)
    expect(find(narrowed, 'won_on_defaults')).toMatchObject({
      result: find(defaults, 'won_on_defaults').result,
      computedAt: find(defaults, 'won_on_defaults').computedAt,
      cached: true,
      filters: [],
    })

    now = new Date('2026-10-23T12:00:00Z')
    const sql = await engine.widgetSql(owner, 'totals', 'won_on_defaults', { period: 'all_time' })
    expect(sql).toEqual({
      sql: "select count(*) as value from models.deals where is_won and (closed_at >= local_day_start(closed_at, '2026-07-26') AND closed_at < local_day_start(closed_at, '2026-10-24')) ",
      filters: [],
    })
  })

  test('completePeriodsOnly drops the bucket that contains today, and only that one, at every grain', async () => {
    const engine = await openTestEngine({ clock: () => new Date('2026-11-05T09:00:00Z') })
    const daily =
      "select {{grain: ts}} as bucket, count(*) as events from (select timestamp '2026-11-05 08:00:00' - to_days(n::int) as ts from range(0, 800) t(n)) group by 1 order by 1"
    const old =
      "select {{grain: ts}} as bucket, count(*) as events from (select timestamp '2020-03-16' + to_days(n::int) as ts from range(0, 400) t(n)) group by 1 order by 1"
    const saved = await engine.saveDashboard(owner, {
      id: 'c',
      title: 'C',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'week' }],
      blocks: [
        w('every', 'bar', { x: 'bucket', y: 'events', sql: daily }),
        w('complete', 'bar', { x: 'bucket', y: 'events', sql: daily, completePeriodsOnly: true }),
        w('old_every', 'line', { x: 'bucket', y: 'events', sql: old }),
        w('old_complete', 'line', { x: 'bucket', y: 'events', sql: old, completePeriodsOnly: true }),
      ],
    })
    expect(saved.result).toEqual({ saved: true, dashboard: 'c', blocks: 4, liveValues: [], unresolved: [] })

    const openBuckets = {
      day: '2026-11-05',
      week: '2026-11-02',
      month: '2026-11-01',
      quarter: '2026-10-01',
      year: '2026-01-01',
    } as const
    for (const [grain, openBucket] of Object.entries(openBuckets) as [keyof typeof openBuckets, string][]) {
      const view = await engine.dashboard(owner, 'c', { grain })
      for (const widget of view.widgets) expect(widget.error).toBeNull()
      const [every, complete, oldEvery, oldComplete] = view.widgets.map((widget) => widget.result!.rows)
      expect(String(every!.at(-1)!.bucket).slice(0, 10)).toBe(openBucket)
      expect(complete).toEqual(every!.slice(0, -1))
      expect(view.widgets[1]).toMatchObject({ grain, filters: ['grain'] })
      expect(oldEvery!.length).toBeGreaterThan(0)
      expect(oldComplete).toEqual(oldEvery!)
    }
  })

  test('limit keeps the N largest rows by y in query order and sums the rest into Other, drawn last', async () => {
    const engine = await openTestEngine()
    const byDomain =
      "select 'd' || lpad(n::varchar, 2, '0') as domain, n::int as stories, 'x' as note from range(1, 21) t(n) order by 1"
    const saved = await engine.saveDashboard(owner, {
      id: 't',
      title: 'T',
      blocks: [
        w('top', 'bar', { x: 'domain', y: 'stories', limit: 8, sql: byDomain }),
        w('all', 'bar', { x: 'domain', y: 'stories', limit: 20, sql: byDomain }),
        w('slices', 'pie', { x: 'domain', y: 'stories', limit: 6, sql: byDomain }),
      ],
    })
    expect(saved.result).toEqual({ saved: true, dashboard: 't', blocks: 3, liveValues: [], unresolved: [] })

    const view = await engine.dashboard(owner, 't')
    const find = (id: string) => view.widgets.find((widget) => widget.id === id)!
    for (const widget of view.widgets) expect(widget.error).toBeNull()
    expect(find('top').result!.columns.map((column) => column.name)).toEqual(['domain', 'stories', 'note'])
    expect(find('top').result!.rows).toEqual([
      ...Array.from({ length: 8 }, (_, i) => ({ domain: `d${13 + i}`, stories: 13 + i, note: 'x' })),
      { domain: 'Other', stories: 78, note: null },
    ])
    expect(find('all').result!.rows).toHaveLength(20)
    expect(find('all').result!.rows.some((row) => row.domain === 'Other')).toBe(false)
    expect(find('slices').result!.rows.map((row) => row.domain)).toEqual([
      'd15',
      'd16',
      'd17',
      'd18',
      'd19',
      'd20',
      'Other',
    ])
    const again = await engine.dashboard(owner, 't')
    expect(again.widgets[0]).toMatchObject({ cached: true, result: find('top').result })
  })

  test('a change to the shaping alone, with the same SQL, reshapes the rows rather than serving the old ones', async () => {
    const engine = await openTestEngine()
    const byDomain =
      "select 'd' || lpad(n::varchar, 2, '0') as domain, n::int as stories from range(1, 21) t(n) order by 1"
    const daily =
      'select {{grain: ts}} as bucket, count(*) as events from (select now()::timestamp - to_days(n::int) as ts from range(0, 100) t(n)) group by 1 order by 1'
    const dashboard = (top: Partial<WidgetDef>, complete: Partial<WidgetDef>): DashboardDef => ({
      id: 's',
      title: 'S',
      filters: [{ id: 'grain', label: 'Grain', type: 'grain', default: 'week' }],
      blocks: [
        w('top', 'bar', { x: 'domain', y: 'stories', sql: byDomain, ...top }),
        w('complete', 'bar', { x: 'bucket', y: 'events', sql: daily, clock: 'day', ...complete }),
      ],
    })
    const rows = async () => {
      const view = await engine.dashboard(owner, 's')
      return view.widgets.map((widget) => widget.result!.rows.length)
    }

    await engine.saveDashboard(owner, dashboard({ limit: 8 }, {}))
    const every = (await rows())[1]!
    expect(await rows()).toEqual([9, every])

    await engine.saveDashboard(owner, dashboard({ limit: 5 }, { completePeriodsOnly: true }))
    expect(await rows()).toEqual([6, every - 1])

    await engine.saveDashboard(owner, dashboard({}, {}))
    expect(await rows()).toEqual([20, every])
  })

  test('saving validates placeholders, defaults, optional blocks and options queries', async () => {
    const engine = await demoEngine()
    const save = async (dashboard: Partial<DashboardDef>) => {
      const saved = await engine.saveDashboard(owner, {
        id: 'f',
        title: 'F',
        blocks: [],
        ...dashboard,
      } as DashboardDef)
      return saved.result
    }
    const ownerFilter = {
      id: 'owner',
      label: 'Owner',
      type: 'select' as const,
      options: 'select distinct owner from models.deals',
    }

    expect(
      await save({
        blocks: [w('a', 'kpi', { sql: 'select count(*) as value from models.deals where owner = {{ownr}}' })],
      }),
    ).toEqual({
      saved: false,
      errors: [{ widget: 'a', error: expect.stringContaining('Unknown filter "ownr"') }],
    })
    expect(
      await save({
        filters: [ownerFilter],
        blocks: [
          w('a', 'kpi', { sql: 'select count(*) as value from models.deals where owner = {{owner}}' }),
        ],
      }),
    ).toEqual({
      saved: false,
      errors: [{ widget: 'a', error: expect.stringContaining('has no value and no default') }],
    })
    expect(await save({ filters: [{ ...ownerFilter, options: 'select nope from models.deals' }] })).toEqual({
      saved: false,
      errors: [{ filter: 'owner', error: expect.stringContaining('Options query:') }],
    })
    expect(await save({ filters: [{ id: 'p', label: 'P', type: 'date_range', default: 'soon' }] })).toEqual({
      saved: false,
      errors: [{ error: expect.stringContaining("isn't a date preset") }],
    })
    const brokenWhenEmpty =
      'select count(*) as value from models.deals where [[owner = {{owner}} and]] true and'
    const result = await save({
      filters: [{ ...ownerFilter, default: 'x' }],
      blocks: [w('a', 'kpi', { sql: `${brokenWhenEmpty} true` })],
    })
    expect(result.saved).toBe(true)
    const broken = await save({
      filters: [{ ...ownerFilter, default: 'x' }],
      blocks: [
        w('a', 'kpi', { sql: 'select count(*) as value from models.deals where [[owner = {{owner}}]]' }),
      ],
    })
    expect(broken).toEqual({
      saved: false,
      errors: [{ widget: 'a', error: expect.stringContaining('With optional filters empty') }],
    })
    expect(
      await save({
        blocks: [
          w('a', 'bar', {
            x: 'month',
            y: 'won',
            completePeriodsOnly: true,
            sql: "select strftime(date_trunc('month', closed_at), '%Y-%m') as month, sum(amount) as won from models.deals where is_won group by 1 order by 1",
          }),
        ],
      }),
    ).toEqual({
      saved: false,
      errors: [
        { widget: 'a', error: expect.stringContaining('completePeriodsOnly needs {{grain: column}}') },
      ],
    })

    expect(
      await save({
        filters: [
          ownerFilter,
          { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
        ],
        blocks: [
          w('a', 'kpi', {
            sql: 'select count(*) as value from models.deals where {{period: closed_at}} [[and owner = {{owner}}]]',
          }),
        ],
      }),
    ).toEqual({ saved: true, dashboard: 'f', blocks: 1, liveValues: [], unresolved: [] })
  })
})
