import { describe, expect, test } from 'bun:test'
import { shownFilters } from '~/features/dashboard/filters/filter-reading'
import type { LiveValueDashboard } from '~/features/dashboard/text/live-value'
import {
  liveValueChoices,
  narrowLiveValueChoices,
  type LiveValueGroup,
} from '~/features/dashboard/text/live-value-choices'
import type { ColumnKind, DashboardFilter, WidgetData, WidgetDef } from '~/lib/engine'

type Row = Record<string, unknown>

const NOW_MS = Date.parse('2026-11-25T11:00:00.000Z')

function ran(id: string, rows: Row[], kinds: Record<string, ColumnKind> = {}, run: Partial<WidgetData> = {}) {
  const names = [...new Set([...Object.keys(kinds), ...rows.flatMap((row) => Object.keys(row))])]
  return {
    id,
    result: {
      columns: names.map((name) => ({ name, type: 'VARCHAR', kind: kinds[name] ?? 'number' })),
      rows,
    },
    error: null,
    cached: true,
    computedAt: '2026-11-25T10:42:00.000Z',
    durationMs: 4,
    dependencies: [],
    filters: [],
    grain: null,
    grainFilter: null,
    grainColumn: null,
    comparison: null,
    breakdown: null,
    ignoresFilters: false,
    ...run,
  } satisfies WidgetData
}

const revenue: WidgetDef = {
  id: 'revenue',
  title: 'Revenue',
  type: 'kpi',
  format: 'currency',
  sql: 'select 48213.4 as value, 42000 as previous',
}

const byRegion: WidgetDef = {
  id: 'by_region',
  title: 'Revenue by region',
  type: 'table',
  sql: 'select region, revenue from sales order by revenue desc',
  y: 'revenue',
  format: 'currency',
  compact: true,
}

const regions = ran(
  'by_region',
  [
    { region: 'EMEA', revenue: 1_200_000 },
    { region: 'APAC', revenue: 800_000 },
    { region: 'AMER', revenue: 650_000 },
  ],
  { region: 'string' },
)

const sep = { kind: 'previous', from: '2026-09-01', to: '2026-10-01' } as const

function dashboard(
  widgets: WidgetDef[],
  results: WidgetData[],
  filters: DashboardFilter[] = [],
): LiveValueDashboard {
  return {
    blocks: [{ id: 'summary', type: 'text', markdown: 'Revenue is {{revenue.value}}' }, ...widgets],
    results,
    currency: 'USD',
    filters: shownFilters(filters, {}, undefined, null, {}),
    slowReload: false,
  }
}

const listed = (groups: LiveValueGroup[]) =>
  groups.map((group) => ({
    title: group.title,
    note: group.note,
    choices: group.choices.map(
      (choice) =>
        `${choice.label}${choice.row === 'no-row-choice' ? '' : ` (${choice.row} row)`}: ${choice.shown.text}`,
    ),
  }))

const sourcesOf = (groups: LiveValueGroup[]) => groups.flatMap((group) => group.choices.map((c) => c.source))

describe('the live values a picker offers', () => {
  test("lists the dashboard's widgets by title, with their columns and current values as a sentence prints them", () => {
    const on = dashboard([revenue], [ran('revenue', [{ value: 48213.4 }])])
    expect(listed(liveValueChoices(on, NOW_MS))).toEqual([
      { title: 'Revenue', note: null, choices: ['value: $48,213'] },
    ])
    expect(sourcesOf(liveValueChoices(on, NOW_MS))).toEqual(['{{revenue.value}}'])
  })

  test('a widget whose query failed is listed and says so, with nothing to pick', () => {
    const failed = ran('revenue', [], {}, { result: null, error: 'Table sales has no column amount' })
    expect(listed(liveValueChoices(dashboard([revenue], [failed]), NOW_MS))).toEqual([
      { title: 'Revenue', note: "Couldn't run: Table sales has no column amount", choices: [] },
    ])
  })

  test('offers change and comparison for a widget that has them, so "+14.8% vs Sep" is two picks', () => {
    const kpi = ran('revenue', [{ value: 48213.4, previous: 42000 }], {}, { comparison: sep })
    expect(listed(liveValueChoices(dashboard([revenue], [kpi]), NOW_MS))[0]?.choices).toEqual([
      'value: $48,213',
      'previous: $42K',
      'change: +14.8%',
      'comparison: Sep',
    ])
  })

  test('offers no change without value and previous, and no comparison without a comparison placeholder', () => {
    const plain = ran('revenue', [{ value: 48213.4 }])
    const sources = sourcesOf(liveValueChoices(dashboard([revenue], [plain]), NOW_MS))
    expect(sources).toEqual(['{{revenue.value}}'])
  })

  test('a result column named change or comparison is offered once, as that column', () => {
    const own = ran('revenue', [{ value: 1, previous: 2, change: 0.5 }])
    expect(sourcesOf(liveValueChoices(dashboard([revenue], [own]), NOW_MS))).toEqual([
      '{{revenue.value}}',
      '{{revenue.previous}}',
      '{{revenue.change}}',
    ])
  })

  test('a result column named change or comparison is offered on a widget that has no change or comparison of its own', () => {
    const own = ran('revenue', [{ change: 'up', comparison: 'last week' }], {
      change: 'string',
      comparison: 'string',
    })
    expect(listed(liveValueChoices(dashboard([revenue], [own]), NOW_MS))[0]?.choices).toEqual([
      'change: up',
      'comparison: last week',
    ])
  })

  test('offers the first row beside the last only where the result has more than one row', () => {
    expect(listed(liveValueChoices(dashboard([byRegion], [regions]), NOW_MS))[0]?.choices).toEqual([
      'region (last row): AMER',
      'region (first row): EMEA',
      'revenue (last row): $650K',
      'revenue (first row): $1.2M',
    ])
    expect(sourcesOf(liveValueChoices(dashboard([byRegion], [regions]), NOW_MS))).toContain(
      '{{by_region.region: first}}',
    )
  })

  test('a widget that returned no rows lists its columns, reading "—"', () => {
    const none = ran('by_region', [], { region: 'string', revenue: 'number' })
    expect(listed(liveValueChoices(dashboard([byRegion], [none]), NOW_MS))[0]?.choices).toEqual([
      'region: —',
      'revenue: —',
    ])
  })

  test('leaves out a column whose name a live value cannot spell', () => {
    const spaced = ran('revenue', [{ value: 1, 'total revenue': 2 }])
    expect(sourcesOf(liveValueChoices(dashboard([revenue], [spaced]), NOW_MS))).toEqual(['{{revenue.value}}'])
  })

  test('a widget yet to run is listed and says so', () => {
    expect(listed(liveValueChoices(dashboard([revenue], []), NOW_MS))).toEqual([
      { title: 'Revenue', note: "Hasn't run yet", choices: [] },
    ])
  })

  test("lists the dashboard's filters after its widgets, with their current values", () => {
    const period: DashboardFilter = {
      id: 'period',
      label: 'Period',
      type: 'date_range',
      default: 'last_30_days',
    }
    const region: DashboardFilter = { id: 'region', label: 'Region', type: 'select', multiple: true }
    const on = dashboard([revenue], [ran('revenue', [{ value: 48213.4 }])], [period, region])
    expect(listed(liveValueChoices(on, NOW_MS))).toEqual([
      { title: 'Revenue', note: null, choices: ['value: $48,213'] },
      { title: 'Filters', note: null, choices: ['Period: Last 30 days', 'Region: All'] },
    ])
    expect(sourcesOf(liveValueChoices(on, NOW_MS)).slice(1)).toEqual(['{{period}}', '{{region}}'])
  })
})

describe('narrowing the picker by what is typed', () => {
  const period: DashboardFilter = {
    id: 'period',
    label: 'Period',
    type: 'date_range',
    default: 'last_30_days',
  }
  const kpi = ran('revenue', [{ value: 48213.4, previous: 42000 }], {}, { comparison: sep })
  const on = dashboard([revenue, byRegion], [kpi, regions], [period])
  const narrowed = (query: string) => sourcesOf(narrowLiveValueChoices(liveValueChoices(on, NOW_MS), query))

  test('nothing typed keeps every choice', () => {
    expect(narrowed('  ')).toEqual(sourcesOf(liveValueChoices(on, NOW_MS)))
  })

  test("matches a widget's title, a column, the row and a filter's label, ignoring case", () => {
    expect(narrowed('chan')).toEqual(['{{revenue.change}}'])
    expect(narrowed('by region first')).toEqual([
      '{{by_region.region: first}}',
      '{{by_region.revenue: first}}',
    ])
    expect(narrowed('PERIOD')).toEqual(['{{period}}'])
  })

  test('keeps a group only while one of its choices matches, and a failed widget while its title does', () => {
    const failed = ran('by_region', [], {}, { result: null, error: 'boom' })
    const broken = liveValueChoices(dashboard([revenue, byRegion], [kpi, failed]), NOW_MS)
    expect(narrowLiveValueChoices(broken, 'region').map((group) => group.title)).toEqual([
      'Revenue by region',
    ])
    expect(narrowLiveValueChoices(broken, 'value').map((group) => group.title)).toEqual(['Revenue'])
  })
})
