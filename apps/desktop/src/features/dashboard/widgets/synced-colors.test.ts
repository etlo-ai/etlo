import { describe, expect, test } from 'bun:test'
import { resolveColor } from './chart-series'
import { dashboardColors } from './synced-colors'
import type { DashboardDef, WidgetData, WidgetDef } from '~/lib/engine'

function widgetData(
  id: string,
  columns: { name: string; kind: 'string' | 'number' }[],
  rows: Record<string, unknown>[],
  extra: Partial<WidgetData> = {},
): [string, WidgetData] {
  return [
    id,
    {
      id,
      result: {
        columns: columns.map((c) => ({
          name: c.name,
          type: c.kind === 'number' ? 'DOUBLE' : 'VARCHAR',
          kind: c.kind,
        })),
        rows,
      },
      error: null,
      cached: false,
      computedAt: '2026-01-01T00:00:00Z',
      durationMs: 1,
      dependencies: [],
      filters: [],
      grain: null,
      grainColumn: null,
      grainFilter: null,
      comparison: null,
      breakdown: null,
      ignoresFilters: false,
      ...extra,
    },
  ]
}

function widget(id: string, type: WidgetDef['type'], fields: Partial<WidgetDef> = {}): WidgetDef {
  return { id, title: id, type, sql: 'select 1', ...fields }
}

describe('dashboardColors', () => {
  test('returns undefined when neither syncColors nor seriesColors is configured', () => {
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      blocks: [widget('b', 'bar', { x: 'm', y: 'v', series: 's' })],
    }
    const results = new Map([
      widgetData(
        'b',
        [
          { name: 'm', kind: 'string' },
          { name: 's', kind: 'string' },
          { name: 'v', kind: 'number' },
        ],
        [{ m: 'Jan', s: 'Enterprise', v: 10 }],
      ),
    ])

    expect(dashboardColors(dashboard, results)).toBeUndefined()
    expect(dashboardColors({ ...dashboard, syncColors: false, seriesColors: {} }, results)).toBeUndefined()
  })

  test('honors seriesColors pins even when syncColors is false', () => {
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      seriesColors: { Enterprise: 'chart-3', SMB: '#216ee1' },
      blocks: [widget('b', 'bar', { x: 'm', y: 'v', series: 's' })],
    }
    const results = new Map([
      widgetData(
        'b',
        [
          { name: 'm', kind: 'string' },
          { name: 's', kind: 'string' },
          { name: 'v', kind: 'number' },
        ],
        [
          { m: 'Jan', s: 'Enterprise', v: 10 },
          { m: 'Jan', s: 'Mid', v: 5 },
        ],
      ),
    ])

    const colors = dashboardColors(dashboard, results)
    expect(colors?.pinned.get('Enterprise')).toBe('chart-3')
    expect(colors?.pinned.get('SMB')).toBe('#216ee1')
    expect(colors?.synced.get('Enterprise')).toBe('chart-3')
    expect(colors?.synced.get('SMB')).toBe('#216ee1')
    expect(colors?.synced.get('Mid')).toBeUndefined()
  })

  test('assigns consistent colors across chart types in document order and resolves metric widgets', () => {
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      syncColors: true,
      blocks: [
        { id: 'intro', type: 'text', markdown: '# Overview' },
        widget('rev_by_seg', 'bar', { x: 'month', y: 'rev', series: 'segment' }),
        widget('share_pie', 'pie', { x: 'segment', y: 'rev' }),
        widget('metric_scatter', 'scatter', { metric: 'deal_value' }),
        widget('wide_line', 'line', { x: 'month', y: ['won', 'lost'] }),
      ],
    }
    const results = new Map([
      widgetData(
        'rev_by_seg',
        [
          { name: 'month', kind: 'string' },
          { name: 'segment', kind: 'string' },
          { name: 'rev', kind: 'number' },
        ],
        [
          { month: 'Jan', segment: 'Enterprise', rev: 100 },
          { month: 'Jan', segment: 'SMB', rev: 50 },
          { month: 'Feb', segment: null, rev: 10 },
        ],
      ),
      widgetData(
        'share_pie',
        [
          { name: 'segment', kind: 'string' },
          { name: 'rev', kind: 'number' },
        ],
        [
          { segment: 'SMB', rev: 50 },
          { segment: 'Enterprise', rev: 100 },
          { segment: 'Mid', rev: 30 },
        ],
      ),
      widgetData(
        'metric_scatter',
        [
          { name: 'days', kind: 'number' },
          { name: 'amount', kind: 'number' },
          { name: 'segment', kind: 'string' },
        ],
        [
          { days: 10, amount: 40, segment: 'Mid' },
          { days: 20, amount: 80, segment: 'Gov' },
        ],
        { resolved: { title: 'Metric scatter', x: 'days', y: 'amount', series: 'segment' } },
      ),
      widgetData(
        'wide_line',
        [
          { name: 'month', kind: 'string' },
          { name: 'won', kind: 'number' },
          { name: 'lost', kind: 'number' },
        ],
        [{ month: 'Jan', won: 20, lost: 5 }],
      ),
    ])

    const colors = dashboardColors(dashboard, results)
    expect(colors?.synced.get('Enterprise')).toBe('chart-1')
    expect(colors?.synced.get('SMB')).toBe('chart-2')
    expect(colors?.synced.get('(none)')).toBe('chart-3')
    expect(colors?.synced.get('Mid')).toBe('chart-4')
    expect(colors?.synced.get('Gov')).toBe('chart-5')
    expect(colors?.synced.get('won')).toBe(resolveColor(undefined, 5))
    expect(colors?.synced.get('lost')).toBe(resolveColor(undefined, 6))
    expect(resolveColor(colors?.synced.get('won'), 0)).toBe(resolveColor(undefined, 5))
  })

  test('skips pinned chart-1..5 tokens for unseen series and excludes funnel steps from auto-cycling', () => {
    const dashboard: DashboardDef = {
      id: 'd',
      title: 'D',
      syncColors: true,
      seriesColors: { Enterprise: 'chart-2', Checkout: 'chart-4' },
      blocks: [
        widget('checkout_funnel', 'funnel', { x: 'stage', y: 'users' }),
        widget('by_seg', 'bar', { x: 'month', y: 'rev', series: 'segment' }),
      ],
    }
    const results = new Map([
      widgetData(
        'checkout_funnel',
        [
          { name: 'stage', kind: 'string' },
          { name: 'users', kind: 'number' },
        ],
        [
          { stage: 'Visit', users: 1000 },
          { stage: 'Signup', users: 400 },
          { stage: 'Checkout', users: 120 },
        ],
      ),
      widgetData(
        'by_seg',
        [
          { name: 'month', kind: 'string' },
          { name: 'segment', kind: 'string' },
          { name: 'rev', kind: 'number' },
        ],
        [
          { month: 'Jan', segment: 'SMB', rev: 20 },
          { month: 'Jan', segment: 'Mid', rev: 30 },
          { month: 'Jan', segment: 'Enterprise', rev: 90 },
          { month: 'Jan', segment: 'Gov', rev: 10 },
          { month: 'Jan', segment: 'Edu', rev: 5 },
        ],
      ),
    ])

    const colors = dashboardColors(dashboard, results)
    expect(colors?.synced.has('Visit')).toBe(false)
    expect(colors?.synced.has('Signup')).toBe(false)
    expect(colors?.pinned.get('Checkout')).toBe('chart-4')
    expect(colors?.pinned.has('Visit')).toBe(false)

    expect(colors?.synced.get('Enterprise')).toBe('chart-2')
    expect(colors?.synced.get('SMB')).toBe('chart-1')
    expect(colors?.synced.get('Mid')).toBe('chart-3')
    expect(colors?.synced.get('Gov')).toBe('chart-5')
    expect(colors?.synced.get('Edu')).toBe(resolveColor(undefined, 5))
  })
})
