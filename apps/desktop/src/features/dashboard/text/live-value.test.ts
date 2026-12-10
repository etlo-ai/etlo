import { describe, expect, test } from 'bun:test'
import { readLiveValue } from '@etlo/live-value'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { shownFilters } from '~/features/dashboard/filters/filter-reading'
import {
  dimsOnSlowReload,
  liveValueClick,
  liveValueDims,
  liveValueTarget,
  showLiveValue,
  type LiveValueDashboard,
} from '~/features/dashboard/text/live-value'
import { formatMoment } from '~/lib/format'
import type {
  BlockDef,
  ColumnKind,
  DashboardFilter,
  FilterOptions,
  WidgetData,
  WidgetDef,
} from '~/lib/engine'

type Row = Record<string, unknown>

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
  sort: { column: 'region', direction: 'asc' },
}

const summary: BlockDef = { id: 'summary', type: 'text', markdown: 'Revenue is {{revenue.value}}' }

function dashboard(
  widgets: WidgetDef[],
  results: WidgetData[],
  currency: string | undefined = 'USD',
): LiveValueDashboard {
  return { blocks: [summary, ...widgets], results, currency, filters: [], slowReload: false }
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

const sales = dashboard([revenue, byRegion], [ran('revenue', [{ value: 48213.4, previous: 42000 }]), regions])

const everything = { kind: 'previous', from: null, to: null } as const

const COMPUTED_AT_MS = Date.parse('2026-11-25T10:42:00.000Z')
const NOW_MS = COMPUTED_AT_MS + 60_000
const AS_OF = ` · as of ${formatMoment(COMPUTED_AT_MS, NOW_MS)}`

const shown = (source: string, on: LiveValueDashboard = sales) => showLiveValue(source, on, NOW_MS)

describe('a column', () => {
  test('prints as its KPI prints it, in the dashboard currency', () => {
    expect(shown('{{revenue.value}}').text).toBe('$48,213')
    const euros = dashboard([revenue], [ran('revenue', [{ value: 48213.4 }])], 'EUR')
    expect(shown('{{revenue.value}}', euros).text).toBe('€48,213')
  })

  test("takes the widget's decimals, short form and unit", () => {
    const deals: WidgetDef = { ...revenue, id: 'deals', format: 'number', decimals: 1, unit: 'deals' }
    const short: WidgetDef = { ...revenue, id: 'short', compact: true }
    const on = dashboard(
      [deals, short],
      [ran('deals', [{ value: 1234.56 }]), ran('short', [{ value: 48213.4 }])],
    )
    expect(shown('{{deals.value}}', on).text).toBe('1,234.6 deals')
    expect(shown('{{short.value}}', on).text).toBe('$48.2K')
  })

  test("a column's own override wins over the widget's", () => {
    const overridden: WidgetDef = { ...revenue, columns: { value: { format: 'number', decimals: 2 } } }
    const on = dashboard([overridden], [ran('revenue', [{ value: 48213.4 }])])
    expect(shown('{{revenue.value}}', on).text).toBe('48,213.40')
  })

  test("a table column takes the widget's format only where the table does", () => {
    expect(shown('{{by_region.revenue: first}}').text).toBe('$1.2M')
  })

  test('reads the last row by default and the first with ": first", in the order the query returned', () => {
    expect(shown('{{by_region.region}}').text).toBe('AMER')
    expect(shown('{{by_region.region: first}}').text).toBe('EMEA')
  })

  test('a text column prints its text, and Markdown in it stays as its characters', () => {
    const notes = ran('notes', [{ note: '**EMEA** leads, see [here](https://evil.example)' }], {
      note: 'string',
    })
    const on = dashboard([{ id: 'notes', title: 'Notes', type: 'table', sql: 'select note' }], [notes])
    expect(shown('{{notes.note}}', on).text).toBe('**EMEA** leads, see [here](https://evil.example)')
  })

  test('a result column named change is read as that column', () => {
    const on = dashboard([revenue], [ran('revenue', [{ value: 1, change: 0.5 }])])
    expect(shown('{{revenue.change}}', on)).toMatchObject({ look: 'value', text: '$1' })
  })

  test('hovering it names the widget it comes from and when its result was computed', () => {
    expect(shown('{{revenue.value}}').hover).toBe(`Revenue${AS_OF}`)
    expect(AS_OF).toMatch(/^ · as of \d{1,2}[:.]\d\d(?:\s?[AP]M)?$/)
    const yesterdayIso = '2026-11-24T10:42:00.000Z'
    const yesterday = dashboard([revenue], [ran('revenue', [{ value: 1 }], {}, { computedAt: yesterdayIso })])
    const yesterdayHover = showLiveValue('{{revenue.value}}', yesterday, NOW_MS).hover
    expect(yesterdayHover).toBe(`Revenue · as of ${formatMoment(Date.parse(yesterdayIso), NOW_MS)}`)
    expect(yesterdayHover).toMatch(/2\d/)
    const never = dashboard([revenue], [ran('revenue', [{ value: 1 }], {}, { computedAt: null })])
    expect(shown('{{revenue.value}}', never).hover).toBe('Revenue')
  })

  test('a screen reader hears its value and then its source', () => {
    expect(shown('{{revenue.value}}').spoken).toBe('$48,213, from Revenue')
    expect(shown('{{by_region.region: first}}').spoken).toBe('EMEA, from Revenue by region')
  })
})

describe('a change', () => {
  test('prints what the KPI badge prints, a relative change, with its tone and arrow', () => {
    expect(shown('{{revenue.change}}')).toEqual({
      look: 'change',
      text: '+14.8%',
      hover: `Revenue${AS_OF}`,
      spoken: '+14.8%, from Revenue',
      change: { text: '+14.8%', tone: 'good', direction: 1 },
    })
  })

  test('a percent changes in points', () => {
    const conversion: WidgetDef = { ...revenue, id: 'conversion', title: 'Conversion', format: 'percent' }
    const on = dashboard([conversion], [ran('conversion', [{ value: 0.126, previous: 0.112 }])])
    expect(shown('{{conversion.change}}', on)).toMatchObject({
      text: '+1.4 pts',
      change: { tone: 'good', direction: 1 },
    })
  })

  test("a table's value changes in points only where the table prints the value as a percent", () => {
    const rates: WidgetDef = { id: 'rates', title: 'Rates', type: 'table', format: 'percent', sql: '' }
    const rows = [ran('rates', [{ value: 0.12, previous: 0.1 }])]
    expect(shown('{{rates.value}}', dashboard([rates], rows)).text).toBe('0.12')
    expect(shown('{{rates.change}}', dashboard([rates], rows)).text).toBe('+20%')
    const inY = { ...rates, y: 'value' }
    expect(shown('{{rates.value}}', dashboard([inY], rows)).text).toBe('12%')
    expect(shown('{{rates.change}}', dashboard([inY], rows)).text).toBe('+2.0 pts')
  })

  test('a rise is bad news where lower is better, and no change is flat', () => {
    const churn: WidgetDef = {
      ...revenue,
      id: 'churn',
      title: 'Churn',
      format: 'number',
      lowerIsBetter: true,
    }
    const rising = dashboard([churn], [ran('churn', [{ value: 12, previous: 10 }])])
    const falling = dashboard([churn], [ran('churn', [{ value: 8, previous: 10 }])])
    const level = dashboard([churn], [ran('churn', [{ value: 10, previous: 10 }])])
    expect(shown('{{churn.change}}', rising)).toMatchObject({
      text: '+20%',
      change: { tone: 'bad', direction: 1 },
    })
    expect(shown('{{churn.change}}', falling)).toMatchObject({
      text: '-20%',
      change: { tone: 'good', direction: -1 },
    })
    expect(shown('{{churn.change}}', level)).toMatchObject({
      text: '+0%',
      change: { tone: 'flat', direction: 0 },
    })
  })

  test('follows the row: ": first" compares the first row\'s value and previous', () => {
    const months = ran('revenue', [
      { value: 50, previous: 100 },
      { value: 120, previous: 100 },
    ])
    const on = dashboard([revenue], [months])
    expect(shown('{{revenue.change: first}}', on)).toMatchObject({ text: '-50%', change: { tone: 'bad' } })
    expect(shown('{{revenue.change}}', on)).toMatchObject({ text: '+20%', change: { tone: 'good' } })
  })

  test('a row without value and previous is broken and names the columns a change needs', () => {
    const plain = dashboard([revenue], [ran('revenue', [{ value: 48213.4 }])])
    const missing =
      'Revenue has no change: a change needs the columns value and previous, and its columns are value'
    expect(shown('{{revenue.change}}', plain)).toEqual({
      look: 'broken',
      text: 'revenue.change',
      hover: missing,
      spoken: `Broken value revenue.change: ${missing}`,
    })
    expect(shown('{{by_region.change}}').hover).toBe(
      'Revenue by region has no change: a change needs the columns value and previous, and its columns are region and revenue',
    )
  })

  test('nothing to compare with reads "—" and says why: an earlier value of zero, or all time', () => {
    const zero = dashboard([revenue], [ran('revenue', [{ value: 48213.4, previous: 0 }])])
    const allTime = dashboard(
      [revenue],
      [ran('revenue', [{ value: 48213.4, previous: null }], {}, { comparison: everything })],
    )
    expect(shown('{{revenue.change}}', zero)).toEqual({
      look: 'no-value',
      text: '—',
      hover: 'Revenue has no change to show: its earlier value is zero',
      spoken: 'No value: Revenue has no change to show: its earlier value is zero',
    })
    expect(shown('{{revenue.change}}', allTime)).toEqual({
      look: 'no-value',
      text: '—',
      hover: 'Revenue has no change to show: under all time there is no earlier period',
      spoken: 'No value: Revenue has no change to show: under all time there is no earlier period',
    })
  })

  test('an empty value or previous reads "—" as an empty cell does', () => {
    const empty = dashboard([revenue], [ran('revenue', [{ value: 48213.4, previous: null }])])
    expect(shown('{{revenue.change}}', empty)).toMatchObject({
      text: '—',
      hover: 'Revenue has no value in the column previous of its last row',
    })
  })

  test('a widget that failed reads "—" with its error, as a column does', () => {
    const failed = ran('revenue', [], {}, { result: null, error: 'Binder Error' })
    expect(shown('{{revenue.change}}', dashboard([revenue], [failed]))).toMatchObject({
      look: 'no-value',
      hover: "Revenue couldn't run: Binder Error",
    })
  })
})

describe('a comparison', () => {
  const comparedWith = (comparison: WidgetData['comparison']) =>
    dashboard([revenue], [ran('revenue', [{ value: 48213.4, previous: 42000 }], {}, { comparison })])

  test('names the period the widget\'s query compared with, as the badge does, without "vs"', () => {
    const sep = comparedWith({ kind: 'previous', from: '2026-09-01', to: '2026-10-01' })
    const q3 = comparedWith({ kind: 'previous', from: '2026-07-01', to: '2026-10-01' })
    const yearAgo = comparedWith({ kind: 'year_ago', from: '2025-10-01', to: '2025-10-23' })
    const days = comparedWith({ kind: 'previous', from: '2026-09-25', to: '2026-10-25' })
    expect(shown('{{revenue.comparison}}', sep)).toEqual({
      look: 'value',
      text: 'Sep',
      hover: `Revenue${AS_OF}`,
      spoken: 'Sep, from Revenue',
    })
    expect(shown('{{revenue.comparison}}', q3).text).toBe('Q3')
    expect(shown('{{revenue.comparison}}', yearAgo).text).toBe('last year')
    expect(shown('{{revenue.comparison}}', days).text).toBe('previous 30 days')
  })

  test('under all time it reads "—" and says why', () => {
    expect(shown('{{revenue.comparison}}', comparedWith(everything))).toEqual({
      look: 'no-value',
      text: '—',
      hover: 'Revenue compares with no period: under all time there is no earlier period',
      spoken: 'No value: Revenue compares with no period: under all time there is no earlier period',
    })
  })

  test('a widget whose query holds no comparison placeholder is broken and says what to write', () => {
    const missing =
      "Revenue's query compares with no period; write {{period.previous: <date column>}} or {{period.year_ago: <date column>}} in it"
    expect(shown('{{revenue.comparison}}')).toEqual({
      look: 'broken',
      text: 'revenue.comparison',
      hover: missing,
      spoken: `Broken value revenue.comparison: ${missing}`,
    })
  })

  test('a result column named comparison is read as that column', () => {
    const on = dashboard(
      [revenue],
      [ran('revenue', [{ value: 1, comparison: 'plan' }], { comparison: 'string' })],
    )
    expect(shown('{{revenue.comparison}}', on)).toMatchObject({ look: 'value', text: 'plan' })
  })
})

describe('no value', () => {
  test('a failed query reads "—" and says why, with the error as the engine masked it', () => {
    const failed = ran('revenue', [], {}, { result: null, error: 'Binder Error: token ••••••' })
    expect(shown('{{revenue.value}}', dashboard([revenue], [failed]))).toEqual({
      look: 'no-value',
      text: '—',
      hover: "Revenue couldn't run: Binder Error: token ••••••",
      spoken: "No value: Revenue couldn't run: Binder Error: token ••••••",
    })
  })

  test('no rows, an empty cell and a widget yet to run are told apart', () => {
    const none = dashboard([revenue], [ran('revenue', [], { value: 'number' })])
    const empty = dashboard([revenue], [ran('revenue', [{ value: null }])])
    const waiting = dashboard([revenue], [])
    expect(shown('{{revenue.value}}', none)).toMatchObject({ text: '—', hover: 'Revenue returned no rows' })
    expect(shown('{{revenue.value}}', empty)).toMatchObject({
      text: '—',
      hover: 'Revenue has no value in the column value of its last row',
    })
    expect(shown('{{revenue.value}}', waiting)).toMatchObject({ text: '—', hover: "Revenue hasn't run yet" })
  })
})

describe('broken', () => {
  test('an unknown widget names the widgets there are', () => {
    expect(shown('{{revenu.value}}')).toEqual({
      look: 'broken',
      text: 'revenu.value',
      hover: 'No widget "revenu" on this dashboard; its widgets are revenue and by_region',
      spoken:
        'Broken value revenu.value: No widget "revenu" on this dashboard; its widgets are revenue and by_region',
    })
  })

  test('a text block is no widget', () => {
    expect(shown('{{summary.value}}').hover).toStartWith('No widget "summary"')
  })

  test("an unknown column names the widget's columns", () => {
    expect(shown('{{revenue.amount}}')).toMatchObject({
      look: 'broken',
      hover: 'Revenue has no column "amount"; its columns are value and previous',
    })
  })

  test('an unknown column is broken when the result has no rows too', () => {
    const empty = ran('revenue', [], { value: 'number', previous: 'number' })
    expect(shown('{{revenue.amount}}', dashboard([revenue], [empty]))).toMatchObject({
      look: 'broken',
      hover: 'Revenue has no column "amount"; its columns are value and previous',
    })
    expect(
      shown('{{revenue.change}}', dashboard([revenue], [ran('revenue', [], { value: 'number' })])),
    ).toMatchObject({ look: 'broken' })
  })

  test('a column that is not a plain identifier says to alias it', () => {
    expect(shown('{{revenue."Total"}}')).toMatchObject({ look: 'broken', text: 'revenue."Total"' })
    expect(shown('{{revenue."Total"}}').hover).toContain('alias')
  })
})

const period: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }
const region: DashboardFilter = { id: 'region', label: 'Region', type: 'select', multiple: true }
const grain: DashboardFilter = { id: 'grain', label: 'Grain', type: 'grain', default: 'auto' }
const customer: DashboardFilter = { id: 'customer', label: 'Customer', type: 'text' }
const minimum: DashboardFilter = { id: 'minimum', label: 'Minimum deal', type: 'number' }

const regionLabels: FilterOptions[string] = {
  options: [
    { value: 'emea', label: 'EMEA' },
    { value: 'apac', label: 'APAC' },
    { value: 'amer', label: 'AMER' },
  ],
  error: null,
}

function filtered(state: FilterState, on: LiveValueDashboard = sales): LiveValueDashboard {
  const filters = [period, region, grain, customer, minimum]
  return { ...on, filters: shownFilters(filters, state, { region: regionLabels }, 'week', {}) }
}

const filterText = (source: string, state: FilterState = {}) => shown(source, filtered(state)).text

describe('a filter', () => {
  test('a date filter prints its period as its control does', () => {
    expect(filterText('{{period}}')).toBe('Last 30 days')
    expect(filterText('{{period}}', { period: 'this_month' })).toBe('This month')
    expect(filterText('{{period}}', { period: '2026-09-01..2026-09-30' })).toBe('Sep 1 – Sep 30, 2026')
    expect(filterText('{{period}}', { period: '2025-12-15..2026-01-15' })).toBe('Dec 15, 2025 – Jan 15, 2026')
    expect(filterText('{{period}}', { period: '2026-09-01..' })).toBe('Since Sep 1, 2026')
    expect(filterText('{{period}}', { period: null })).toBe('All time')
  })

  test('a select filter prints its chosen value, its values, or All', () => {
    expect(filterText('{{region}}', { region: ['emea'] })).toBe('EMEA')
    expect(filterText('{{region}}', { region: ['emea', 'apac'] })).toBe('EMEA, APAC')
    expect(filterText('{{region}}', { region: ['emea', 'apac', 'amer'] })).toBe('3 selected')
    expect(filterText('{{region}}')).toBe('All')
  })

  test('a select value with no label yet prints the value itself', () => {
    const on: LiveValueDashboard = {
      ...sales,
      filters: shownFilters([region], { region: 'emea' }, undefined, null, {}),
    }
    expect(shown('{{region}}', on).text).toBe('emea')
  })

  test('a grain filter prints its grain, and Auto the grain it resolved to', () => {
    expect(filterText('{{grain}}')).toBe('Auto (week)')
    expect(filterText('{{grain}}', { grain: 'month' })).toBe('Month')
  })

  test('a text or number filter prints what was typed, or Any', () => {
    expect(filterText('{{customer}}', { customer: 'Acme' })).toBe('Acme')
    expect(filterText('{{customer}}')).toBe('Any')
    expect(filterText('{{minimum}}', { minimum: 5000 })).toBe('5,000')
    expect(filterText('{{minimum}}')).toBe('Any')
  })

  test('a value typed with Markdown in it stays as its characters', () => {
    expect(filterText('{{customer}}', { customer: '**Acme** [x](https://evil.example)' })).toBe(
      '**Acme** [x](https://evil.example)',
    )
  })

  test('reads as a value, and hovering it names the filter', () => {
    expect(shown('{{region}}', filtered({ region: ['emea'] }))).toEqual({
      look: 'value',
      text: 'EMEA',
      hover: 'Region',
      spoken: 'EMEA, from Region',
    })
  })

  test('changes when the filter changes', () => {
    const before = filtered({ region: ['emea'] })
    const after = filtered({ region: ['apac'] })
    expect(shown('{{region}}', before).text).toBe('EMEA')
    expect(shown('{{region}}', after).text).toBe('APAC')
  })

  test("an unknown filter is broken and names the dashboard's filters", () => {
    expect(shown('{{regoin}}', filtered({}))).toEqual({
      look: 'broken',
      text: 'regoin',
      hover:
        'No filter "regoin" on this dashboard; its filters are period, region, grain, customer and minimum',
      spoken:
        'Broken value regoin: No filter "regoin" on this dashboard; its filters are period, region, grain, customer and minimum',
    })
    expect(shown('{{region}}').hover).toBe('No filter "region" on this dashboard; it has no filters')
    const onlyPeriod = { ...sales, filters: shownFilters([period], {}, undefined, null, {}) }
    expect(shown('{{region}}', onlyPeriod).hover).toBe(
      'No filter "region" on this dashboard; its only filter is period',
    )
  })

  test('a widget id without a dot is no filter, and says how to read the widget', () => {
    expect(shown('{{revenue}}', filtered({}))).toMatchObject({ look: 'broken', text: 'revenue' })
    expect(shown('{{revenue}}', filtered({})).hover).toEndWith(
      '; revenue is a widget, so name one of its columns: {{revenue.value}}',
    )
  })

  test('a widget and a filter with the same id are each read by their own form', () => {
    const regionWidget: WidgetDef = { ...byRegion, id: 'region', title: 'Top region' }
    const on = filtered(
      { region: ['apac', 'amer'] },
      dashboard([regionWidget], [{ ...regions, id: 'region' }]),
    )
    expect(shown('{{region}}', on)).toMatchObject({ look: 'value', text: 'APAC, AMER', hover: 'Region' })
    expect(shown('{{region.region: first}}', on)).toMatchObject({
      look: 'value',
      text: 'EMEA',
      hover: `Top region${AS_OF}`,
    })
  })
})

describe('a click on a live value', () => {
  const target = (source: string, on: LiveValueDashboard = sales) =>
    liveValueTarget(readLiveValue(source), on)

  test('while reading goes to the widget it reads, whichever form reads it', () => {
    for (const source of ['{{revenue.value}}', '{{revenue.change: first}}', '{{revenue.comparison}}']) {
      expect(liveValueClick(target(source), { editing: false })).toEqual({
        kind: 'go-to',
        target: { kind: 'widget', id: 'revenue' },
      })
    }
  })

  test("while reading a filter's goes to the filter's control", () => {
    expect(liveValueClick(target('{{region}}', filtered({})), { editing: false })).toEqual({
      kind: 'go-to',
      target: { kind: 'filter', id: 'region' },
    })
  })

  test('while reading a broken one with no widget goes nowhere and leaves the click to the text, which starts editing', () => {
    expect(target('{{revenu.value}}')).toEqual({ kind: 'none' })
    expect(target('{{revenue kpi}}')).toEqual({ kind: 'none' })
    expect(target('{{summary.value}}')).toEqual({ kind: 'none' })
    expect(target('{{regoin}}', filtered({}))).toEqual({ kind: 'none' })
    expect(liveValueClick(target('{{revenu.value}}'), { editing: false })).toEqual({ kind: 'to-text' })
  })

  test('a broken one whose widget is there goes to that widget', () => {
    expect(target('{{revenue.amount}}')).toEqual({ kind: 'widget', id: 'revenue' })
  })

  test('while editing is left to the text, which selects the live value', () => {
    expect(liveValueClick(target('{{revenue.value}}'), { editing: true })).toEqual({ kind: 'to-text' })
  })
})

describe('a slow reload', () => {
  const filtered = ran('revenue', [{ value: 1 }], {}, { filters: ['period'] })
  const unfiltered = ran('revenue', [{ value: 1 }])
  const reloading = (result: WidgetData): LiveValueDashboard => ({
    ...dashboard([revenue], [result]),
    slowReload: true,
  })
  const dims = (source: string, on: LiveValueDashboard) =>
    liveValueDims(liveValueTarget(readLiveValue(source), on), on)

  test('dims a live value with its widget, which dims when it reads a filter', () => {
    expect(dimsOnSlowReload(filtered)).toBe(true)
    expect(dims('{{revenue.value}}', reloading(filtered))).toBe(true)
  })

  test('leaves a live value alone when its widget stays, or while nothing reloads', () => {
    expect(dimsOnSlowReload(unfiltered)).toBe(false)
    expect(dims('{{revenue.value}}', reloading(unfiltered))).toBe(false)
    expect(dims('{{revenue.value}}', dashboard([revenue], [filtered]))).toBe(false)
    expect(dims('{{revenu.value}}', reloading(filtered))).toBe(false)
  })
})
