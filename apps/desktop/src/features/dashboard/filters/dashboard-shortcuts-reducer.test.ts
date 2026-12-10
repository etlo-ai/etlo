import { describe, expect, test } from 'bun:test'
import { parseDay } from '@etlo/calendar'
import {
  dashboardShortcutCommand,
  type ShortcutKeyPress,
} from '~/features/dashboard/filters/dashboard-shortcuts-reducer'
import type { DashboardFilter } from '~/lib/engine'

const TODAY = parseDay('2026-11-30')!

const FILTERS: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'this_month' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'auto' },
  { id: 'region', label: 'Region', type: 'select', multiple: true },
]

function key(keyValue: string, modifiers: Partial<Omit<ShortcutKeyPress, 'key'>> = {}): ShortcutKeyPress {
  return {
    key: keyValue,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    ...modifiers,
  }
}

describe('dashboardShortcutCommand', () => {
  test('steps the primary date_range filter back and forward with brackets and Shift+Arrow', () => {
    const context = { active: true, filters: FILTERS, filterState: {}, today: TODAY }

    expect(dashboardShortcutCommand(key('['), context)).toEqual({
      kind: 'set-filter',
      filterId: 'period',
      value: '2026-10-01..2026-10-31',
    })
    expect(dashboardShortcutCommand(key(']'), context)).toEqual({
      kind: 'set-filter',
      filterId: 'period',
      value: '2026-12-01..2026-12-31',
    })
    expect(dashboardShortcutCommand(key('ArrowLeft', { shiftKey: true }), context)).toEqual({
      kind: 'set-filter',
      filterId: 'period',
      value: '2026-10-01..2026-10-31',
    })
    expect(dashboardShortcutCommand(key('ArrowRight', { shiftKey: true }), context)).toEqual({
      kind: 'set-filter',
      filterId: 'period',
      value: '2026-12-01..2026-12-31',
    })
  })

  test('ignores plain ArrowLeft and ArrowRight without Shift', () => {
    const context = { active: true, filters: FILTERS, filterState: {}, today: TODAY }
    expect(dashboardShortcutCommand(key('ArrowLeft'), context)).toBeNull()
    expect(dashboardShortcutCommand(key('ArrowRight'), context)).toBeNull()
  })

  test('sets the grain filter for d, w, m, q, and y', () => {
    const context = { active: true, filters: FILTERS, filterState: {}, today: TODAY }
    expect(dashboardShortcutCommand(key('d'), context)).toEqual({
      kind: 'set-filter',
      filterId: 'grain',
      value: 'day',
    })
    expect(dashboardShortcutCommand(key('w'), context)).toEqual({
      kind: 'set-filter',
      filterId: 'grain',
      value: 'week',
    })
    expect(dashboardShortcutCommand(key('m'), context)).toEqual({
      kind: 'set-filter',
      filterId: 'grain',
      value: 'month',
    })
    expect(dashboardShortcutCommand(key('q'), context)).toEqual({
      kind: 'set-filter',
      filterId: 'grain',
      value: 'quarter',
    })
    expect(dashboardShortcutCommand(key('y'), context)).toEqual({
      kind: 'set-filter',
      filterId: 'grain',
      value: 'year',
    })
  })

  test('ignores shortcuts when inactive (edit mode) or when Cmd/Ctrl/Alt is held', () => {
    const inactive = { active: false, filters: FILTERS, filterState: {}, today: TODAY }
    expect(dashboardShortcutCommand(key('['), inactive)).toBeNull()
    expect(dashboardShortcutCommand(key('m'), inactive)).toBeNull()

    const active = { active: true, filters: FILTERS, filterState: {}, today: TODAY }
    expect(dashboardShortcutCommand(key('[', { metaKey: true }), active)).toBeNull()
    expect(dashboardShortcutCommand(key(']', { ctrlKey: true }), active)).toBeNull()
    expect(dashboardShortcutCommand(key('m', { altKey: true }), active)).toBeNull()
    expect(dashboardShortcutCommand(key('m', { shiftKey: true }), active)).toBeNull()
  })

  test('returns null when no matching filter exists, when period cannot step, or when grain is unchanged', () => {
    const noFilters = { active: true, filters: [], filterState: {}, today: TODAY }
    expect(dashboardShortcutCommand(key('['), noFilters)).toBeNull()
    expect(dashboardShortcutCommand(key('d'), noFilters)).toBeNull()

    const allTime = {
      active: true,
      filters: FILTERS,
      filterState: { period: 'all_time', grain: 'month' },
      today: TODAY,
    }
    expect(dashboardShortcutCommand(key('['), allTime)).toBeNull()
    expect(dashboardShortcutCommand(key('m'), allTime)).toBeNull()
  })
})
