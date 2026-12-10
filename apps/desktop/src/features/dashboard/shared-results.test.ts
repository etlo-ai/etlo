import { UTC } from '@etlo/calendar'
import { describe, expect, test } from 'bun:test'
import { sharedWith } from '~/features/dashboard/shared-results'
import type { DashboardData, DashboardDef, WidgetData } from '~/lib/engine'

const dashboard: DashboardDef = {
  id: 'deals',
  title: 'Deals',
  blocks: [
    { id: 'won', title: 'Won', type: 'kpi', sql: 'select 12 as value' },
    { id: 'lost', title: 'Lost', type: 'kpi', sql: 'select 3 as value' },
  ],
}

function widgetResult(id: string, value: number, run: Partial<WidgetData> = {}): WidgetData {
  return {
    id,
    result: { columns: [{ name: 'value', type: 'INTEGER', kind: 'number' }], rows: [{ value }] },
    error: null,
    cached: true,
    computedAt: '2026-11-05T10:00:00.000Z',
    durationMs: 4,
    dependencies: ['deals'],
    filters: ['period'],
    grain: null,
    grainFilter: null,
    grainColumn: null,
    comparison: null,
    breakdown: null,
    ignoresFilters: false,
    ...run,
  }
}

function answer(widgets: WidgetData[]): DashboardData {
  return {
    dashboard: structuredClone(dashboard),
    widgets,
    filterProblems: {},
    filterCapabilities: {},
    head: 'abc',
    sources: [],
    blockedModels: [],
    tables: [],
    timezone: UTC,
  }
}

const drawn = answer([widgetResult('won', 12), widgetResult('lost', 3, { filters: [] })])

function draftAnswer(lostValue = 3) {
  return {
    ...answer([
      widgetResult('won', 12, { cached: false, computedAt: '2026-11-05T10:05:00.000Z', types: ['kpi'] }),
      widgetResult('lost', lostValue, { filters: [], types: ['kpi'] }),
    ]),
    draft: false,
  }
}

describe('sharedWith', () => {
  test('a draft like the saved dashboard keeps its objects, so the canvas redraws nothing on Edit', () => {
    const shared = sharedWith(draftAnswer(), drawn)
    expect(shared.widgets).toHaveLength(2)
    expect(drawn.widgets).toHaveLength(2)
    expect(shared.dashboard).toBe(drawn.dashboard)
    expect(shared.widgets[0]!.result).toBe(drawn.widgets[0]!.result)
  })

  test("the run stays the draft's: Settings offers the types only the editor's answers carry", () => {
    const shared = sharedWith(draftAnswer(), drawn)
    expect(shared.widgets[0]!.types).toEqual(['kpi'])
    expect(shared.widgets[0]!.computedAt).toBe('2026-11-05T10:05:00.000Z')
  })

  test('a widget whose rows changed draws its new ones; with nothing drawn the answer is kept', () => {
    const shared = sharedWith(draftAnswer(4), drawn)
    expect(shared.widgets).toHaveLength(2)
    expect(shared.widgets[1]!.result).not.toBe(drawn.widgets[1]?.result)
    expect(shared.widgets[1]!.result?.rows).toEqual([{ value: 4 }])
    const fresh = draftAnswer()
    expect(sharedWith(fresh, undefined)).toBe(fresh)
  })

  test('another period keeps the objects of a widget that ignores it, so its chart neither redraws nor draws in', () => {
    const otherPeriod = answer([
      widgetResult('won', 9, { computedAt: '2026-11-05T10:06:00.000Z' }),
      widgetResult('lost', 3, { filters: [] }),
    ])
    const shared = sharedWith(otherPeriod, drawn)
    expect(shared.dashboard).toBe(drawn.dashboard)
    expect(shared.widgets).toHaveLength(2)
    expect(shared.widgets[1]).toBe(drawn.widgets[1])
    expect(shared.widgets[0]!.result?.rows).toEqual([{ value: 9 }])
  })
})
