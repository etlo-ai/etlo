import { describe, expect, test } from 'bun:test'
import type { LiveValueDashboard } from '~/features/dashboard/text/live-value'
import type { BlockDef, DashboardFilter, WidgetData, WidgetDef } from '~/lib/engine'
import { blockTitle, ignoredFiltersBadge } from './blocks'

const period: DashboardFilter = { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' }
const region: DashboardFilter = { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'] }
const widget = (overrides: Partial<WidgetDef> = {}): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'kpi',
  sql: 'select 1 as value',
  ...overrides,
})

test('ignoredFiltersBadge labels all-ignored and per-filter-ignored widgets', () => {
  expect(ignoredFiltersBadge(widget({ ignoresFilters: true }), [period])?.label).toBe('unfiltered')
  expect(ignoredFiltersBadge(widget({ ignoresFilters: ['period'] }), [period, region])).toEqual({
    label: 'Fixed Period',
    tooltip: 'This widget keeps Period fixed at its default.',
  })
  expect(ignoredFiltersBadge(widget({ ignoresFilters: ['period', 'region'] }), [period, region])).toEqual({
    label: 'Fixed 2 filters',
    tooltip: 'This widget keeps Period, Region fixed at their defaults.',
  })
})

test('a widget that reads the filters, and a dashboard with no filters to ignore, show no mark', () => {
  expect(ignoredFiltersBadge(widget(), [period])).toBeNull()
  expect(ignoredFiltersBadge(widget({ ignoresFilters: false }), [period])).toBeNull()
  expect(ignoredFiltersBadge(widget({ ignoresFilters: true }), [])).toBeNull()
  expect(ignoredFiltersBadge(widget({ ignoresFilters: ['missing'] }), [period])).toBeNull()
})

describe("a text block's title", () => {
  const revenue = widget({ id: 'revenue', title: 'Revenue', format: 'currency' })
  const text = (markdown: string): BlockDef => ({ id: 'summary', type: 'text', markdown })
  const result: WidgetData = {
    id: 'revenue',
    result: { columns: [{ name: 'value', type: 'DOUBLE', kind: 'number' }], rows: [{ value: 48213.4 }] },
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
  }
  const on = (block: BlockDef): LiveValueDashboard => ({
    blocks: [block, revenue],
    results: [result],
    currency: 'USD',
    filters: [],
    slowReload: false,
  })
  const title = (markdown: string) => blockTitle(text(markdown), on(text(markdown)))

  test('is its first line, without the Markdown that starts it', () => {
    expect(title('\n## Pipeline\n\nMore')).toBe('Pipeline')
  })

  test('shows its live values as the sentence shows them, never their braces', () => {
    expect(title('# Revenue is {{revenue.value}} today')).toBe('Revenue is $48,213 today')
    expect(title('Revenue is {{revenu.value}}')).toBe('Revenue is revenu.value')
    expect(title('Braces \\{\\{ stay')).toBe('Braces {{ stay')
  })

  test('drops the emphasis of its first line and keeps the words', () => {
    expect(title('**Revenue** is {{revenue.value}}, _up_ ~~a lot~~')).toBe('Revenue is $48,213, up a lot')
  })

  test("of a widget is the widget's title", () => {
    expect(blockTitle(revenue, on(text('x')))).toBe('Revenue')
  })
})
