import { describe, expect, test } from 'bun:test'
import type { DashboardFilter, FilterOptions, WidgetDef } from '~/lib/engine'
import {
  canDrill,
  directFilterAction,
  effectivePickWidget,
  filterActions,
  otherRowNote,
  resolveWidgetPick,
  tableCellMatchesFilter,
  type ChartPick,
} from './drill-actions'

const topDomains: WidgetDef = {
  id: 'by_domain',
  title: 'Stories by domain',
  type: 'bar',
  x: 'domain',
  y: 'stories',
  limit: 8,
  sql: '',
}
const pick = (value: unknown): ChartPick => ({ x: { column: 'domain', value }, anchor: { x: 0, y: 0 } })

describe('the Other row of a top-N widget', () => {
  test('a click on Other says what it sums and that there is nothing to open', () => {
    expect(otherRowNote(topDomains, pick('Other'))).toBe(
      'Other sums the rows past the top 8; there is no single value to filter by or show rows for. Raise limit to see more of them.',
    )
  })

  test('a named row, and an "Other" the query itself returned, drill as usual', () => {
    expect(otherRowNote(topDomains, pick('github.com'))).toBeNull()
    expect(otherRowNote({ ...topDomains, limit: undefined }, pick('Other'))).toBeNull()
    expect(
      otherRowNote(topDomains, { series: { column: 'week', value: 'Other' }, anchor: { x: 0, y: 0 } }),
    ).toBeNull()
  })
})

test('a bar chart of owners sets the owner filter even when its column is called rep', () => {
  const byRep: WidgetDef = {
    id: 'by_rep',
    title: 'Deals by owner',
    type: 'bar',
    x: 'rep',
    y: 'deals',
    sql: '',
  }
  const owner: DashboardFilter = { id: 'owner', label: 'Owner', type: 'select' }
  const options: FilterOptions = { owner: { options: [{ value: 'Ada', label: 'Ada' }], error: null } }
  const clicked = (value: string): ChartPick => ({ x: { column: 'rep', value }, anchor: { x: 0, y: 0 } })

  expect(filterActions(clicked('Ada'), byRep, 'rep', [owner], options)).toEqual([
    { filter: owner, value: 'Ada' },
  ])
  expect(filterActions(clicked('Bob'), byRep, 'rep', [owner], options)).toEqual([])
})

test('a static select filter matches its options even before filterOptions loads', () => {
  const byMedium: WidgetDef = {
    id: 'by_medium',
    title: 'Cards by medium',
    type: 'bar',
    x: 'format',
    y: 'cards',
    sql: '',
  }
  const medium: DashboardFilter = {
    id: 'medium',
    label: 'Medium',
    type: 'select',
    options: [{ value: 'paper', label: 'Paper' }],
  }
  const clicked = (value: string): ChartPick => ({ x: { column: 'format', value }, anchor: { x: 0, y: 0 } })

  expect(filterActions(clicked('paper'), byMedium, 'format', [medium], undefined)).toEqual([
    { filter: medium, value: 'paper' },
  ])
  expect(filterActions(clicked('mtgo'), byMedium, 'format', [medium], undefined)).toEqual([])
  const staleCache: FilterOptions = {
    medium: { options: [{ value: 'mtgo', label: 'MTGO' }], error: null },
  }
  expect(filterActions(clicked('mtgo'), byMedium, 'format', [medium], staleCache)).toEqual([])
})

test('a chart can always be clicked, a number only for the rows behind it', () => {
  expect(canDrill(topDomains, [], false)).toBe(true)
  expect(canDrill({ ...topDomains, type: 'kpi' }, [], false)).toBe(false)
  expect(canDrill({ ...topDomains, type: 'kpi' }, [], true)).toBe(true)
})

describe('direct filter pick', () => {
  const region: DashboardFilter = { id: 'region', label: 'Region', type: 'select', multiple: true }
  const plan: DashboardFilter = { id: 'plan', label: 'Plan', type: 'select' }
  const chart: WidgetDef = {
    id: 'rev',
    title: 'Revenue',
    type: 'bar',
    x: 'region',
    y: 'revenue',
    series: 'plan',
    sql: '',
  }
  const clicked: ChartPick = {
    x: { column: 'region', value: 'EMEA' },
    series: { column: 'plan', value: 'Pro' },
    anchor: { x: 10, y: 20 },
    direct: true,
  }

  test('applies the first matching filter directly when direct is true', () => {
    expect(directFilterAction(clicked, chart, 'region', [region, plan], undefined)).toEqual({
      filter: region,
      value: 'EMEA',
    })
    expect(resolveWidgetPick(clicked, true, chart, 'region', [region, plan], undefined)).toEqual({
      kind: 'filter',
      filter: region,
      value: 'EMEA',
    })
  })

  test('a scatter point is picked by its label column, never as a value of the numeric x axis', () => {
    const days: DashboardFilter = { id: 'days', label: 'Days', type: 'select' }
    const company: DashboardFilter = { id: 'company', label: 'Company', type: 'select' }
    const scatter: WidgetDef = {
      id: 'deals',
      title: 'Deals',
      type: 'scatter',
      x: 'days',
      y: 'amount',
      label: 'company',
      sql: '',
    }
    const point: ChartPick = {
      x: { column: 'company', value: 'Acme' },
      anchor: { x: 10, y: 20 },
      direct: true,
    }
    expect(directFilterAction(point, scatter, 'days', [days], undefined)).toBeNull()
    expect(directFilterAction(point, scatter, 'days', [days, company], undefined)).toEqual({
      filter: company,
      value: 'Acme',
    })
  })

  test('opens the drill popover for normal clicks', () => {
    expect(resolveWidgetPick(clicked, false, chart, 'region', [region, plan], undefined)).toEqual({
      kind: 'popover',
      pick: clicked,
    })
  })

  test('skips both filtering and popover on direct click when no filter matches or row is Other', () => {
    expect(resolveWidgetPick(clicked, true, chart, 'region', [], undefined)).toEqual({ kind: 'ignore' })
    const otherPick: ChartPick = {
      x: { column: 'domain', value: 'Other' },
      anchor: { x: 0, y: 0 },
      direct: true,
    }
    const domainFilter: DashboardFilter = { id: 'domain', label: 'Domain', type: 'select' }
    expect(resolveWidgetPick(otherPick, true, topDomains, 'domain', [domainFilter], undefined)).toEqual({
      kind: 'ignore',
    })
  })
})

describe('table cell drill and filter matching', () => {
  const region: DashboardFilter = { id: 'region', label: 'Region', type: 'select', multiple: true }
  const period: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range' }
  const tableWidget: WidgetDef = {
    id: 'customers',
    title: 'Customers',
    type: 'table',
    sql: '',
  }

  test('canDrill enables table widgets when a select filter is present, rows behind or not', () => {
    expect(canDrill(tableWidget, [region], false)).toBe(true)
    expect(canDrill(tableWidget, [period], true)).toBe(false)
    expect(canDrill({ ...tableWidget, type: 'kpi' }, [region], false)).toBe(false)
  })

  test('tableCellMatchesFilter checks non-empty values whose column matches a select filter', () => {
    expect(tableCellMatchesFilter('region', 'EMEA', [region, period])).toBe(true)
    expect(tableCellMatchesFilter('region', null, [region])).toBe(false)
    expect(tableCellMatchesFilter('region', undefined, [region])).toBe(false)
    expect(tableCellMatchesFilter('customer', 'Acme', [region])).toBe(false)
    expect(tableCellMatchesFilter('period', '2026-01-01', [period])).toBe(false)
  })

  test('table cell pick matches its own column even when resolvedX is another column', () => {
    const cellPick: ChartPick = {
      x: { column: 'region', value: 'EMEA' },
      anchor: { x: 4, y: 8 },
      direct: true,
    }
    expect(filterActions(cellPick, tableWidget, 'customer_id', [region], undefined)).toEqual([
      { filter: region, value: 'EMEA' },
    ])
    expect(resolveWidgetPick(cellPick, true, tableWidget, 'customer_id', [region], undefined)).toEqual({
      kind: 'filter',
      filter: region,
      value: 'EMEA',
    })
    const unrelatedPick: ChartPick = {
      x: { column: 'notes', value: 'EMEA' },
      anchor: { x: 4, y: 8 },
    }
    const options: FilterOptions = { region: { options: [{ value: 'EMEA', label: 'EMEA' }], error: null } }
    expect(filterActions(unrelatedPick, tableWidget, 'customer_id', [region], options)).toEqual([])
  })

  test('chart flipped to View as table matches only the clicked cell column, never the chart x column', () => {
    const country: DashboardFilter = { id: 'country', label: 'Country', type: 'select' }
    const status: DashboardFilter = { id: 'status', label: 'Status', type: 'select' }
    const countryChart: WidgetDef = {
      id: 'deals_by_country',
      title: 'Deals by country',
      type: 'bar',
      x: 'country',
      y: 'deals',
      sql: '',
    }
    const statusCellPick: ChartPick = {
      x: { column: 'status', value: 'Won' },
      anchor: { x: 12, y: 24 },
      direct: true,
    }
    const tableEffective = effectivePickWidget(countryChart, true)
    const options: FilterOptions = {
      country: { options: [{ value: 'US', label: 'US' }], error: null },
      status: { options: [{ value: 'Won', label: 'Won' }], error: null },
    }

    expect(filterActions(statusCellPick, tableEffective, 'country', [country, status], options)).toEqual([
      { filter: status, value: 'Won' },
    ])
    expect(
      resolveWidgetPick(statusCellPick, true, tableEffective, 'country', [country, status], options),
    ).toEqual({
      kind: 'filter',
      filter: status,
      value: 'Won',
    })
    expect(
      resolveWidgetPick(statusCellPick, false, tableEffective, 'country', [country, status], options),
    ).toEqual({
      kind: 'popover',
      pick: statusCellPick,
    })

    const limitedTable = effectivePickWidget({ ...countryChart, limit: 5 }, true)
    const otherRegionPick: ChartPick = {
      x: { column: 'region', value: 'Other' },
      anchor: { x: 12, y: 24 },
      direct: true,
    }
    expect(resolveWidgetPick(otherRegionPick, true, limitedTable, 'country', [region], undefined)).toEqual({
      kind: 'filter',
      filter: region,
      value: 'Other',
    })
  })

  test('allows picking (none) / null values only when the matching filter supports conditions', () => {
    const caps = { region: { supportsConditions: true } }
    const bareCaps = { region: { supportsConditions: false } }
    const nullBarPick: ChartPick = {
      x: { column: 'region', value: null },
      anchor: { x: 4, y: 8 },
      direct: true,
    }
    const barChart: WidgetDef = { id: 'rev', title: 'Rev', type: 'bar', x: 'region', y: 'amount', sql: '' }

    expect(tableCellMatchesFilter('region', null, [region], caps)).toBe(true)
    expect(tableCellMatchesFilter('region', null, [region], bareCaps)).toBe(false)
    expect(filterActions(nullBarPick, barChart, 'region', [region], undefined, caps)).toEqual([
      { filter: region, value: null },
    ])
    expect(filterActions(nullBarPick, barChart, 'region', [region], undefined, bareCaps)).toEqual([])
    expect(resolveWidgetPick(nullBarPick, true, barChart, 'region', [region], undefined, caps)).toEqual({
      kind: 'filter',
      filter: region,
      value: null,
    })
  })

  test('prioritizes byColumn matches over fallback listed matches and never matches null via fallback options', () => {
    const owner: DashboardFilter = { id: 'owner', label: 'Owner', type: 'select' }
    const barChart: WidgetDef = { id: 'rev', title: 'Rev', type: 'bar', x: 'region', y: 'amount', sql: '' }
    const caps = {
      owner: { supportsConditions: true },
      region: { supportsConditions: true },
    }
    const options: FilterOptions = {
      owner: {
        options: [
          { value: 'Ada', label: 'Ada' },
          { value: 'EMEA', label: 'EMEA' },
          { value: null, label: '(none)' },
        ],
        error: null,
      },
      region: {
        options: [
          { value: 'EMEA', label: 'EMEA' },
          { value: null, label: '(none)' },
        ],
        error: null,
      },
    }

    const blankRegionPick: ChartPick = {
      x: { column: 'region', value: null },
      anchor: { x: 4, y: 8 },
      direct: true,
    }
    expect(filterActions(blankRegionPick, barChart, 'region', [owner, region], options, caps)).toEqual([
      { filter: region, value: null },
    ])
    expect(directFilterAction(blankRegionPick, barChart, 'region', [owner, region], options, caps)).toEqual({
      filter: region,
      value: null,
    })

    const sharedValuePick: ChartPick = {
      x: { column: 'region', value: 'EMEA' },
      anchor: { x: 4, y: 8 },
      direct: true,
    }
    expect(filterActions(sharedValuePick, barChart, 'region', [owner, region], options, caps)).toEqual([
      { filter: region, value: 'EMEA' },
      { filter: owner, value: 'EMEA' },
    ])
    expect(directFilterAction(sharedValuePick, barChart, 'region', [owner, region], options, caps)).toEqual({
      filter: region,
      value: 'EMEA',
    })
  })
})
