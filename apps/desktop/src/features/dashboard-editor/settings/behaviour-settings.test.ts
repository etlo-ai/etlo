import { describe, expect, test } from 'bun:test'
import type { WidgetDef, WidgetType } from '~/lib/engine'
import {
  completePeriodsProblem,
  offersCompletePeriods,
  offersTopRows,
  parseLimit,
  topRowsProblem,
} from './behaviour-settings'

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'bar',
  sql: 'select 1',
  x: 'owner',
  y: 'pipeline',
  ...overrides,
})

describe('top rows', () => {
  const owners = {
    columns: [{ name: 'owner', type: 'VARCHAR', kind: 'string' as const }],
    rows: [{ owner: 'Ada' }, { owner: 'Grace' }],
  }
  const weeks = {
    columns: [{ name: 'week', type: 'DATE', kind: 'date' as const }],
    rows: [{ week: '2026-10-19' }, { week: '2026-10-26' }],
  }

  test('is offered on bar and pie charts, which rank their rows', () => {
    const offered = (['bar', 'pie', 'line', 'kpi', 'table'] as const).filter((type) =>
      offersTopRows(widget({ type }), { result: owners }),
    )
    expect(offered).toEqual(['bar', 'pie'])
  })

  test('not on a time axis, whose periods are in order rather than ranked; one set stays, to be cleared', () => {
    expect(offersTopRows(widget({ x: 'week' }), { result: weeks })).toBe(false)
    expect(offersTopRows(widget({ x: 'week', limit: 5 }), { result: weeks })).toBe(true)
  })

  test('is offered before the draft has run, with no rows to go by', () => {
    expect(offersTopRows(widget({}), undefined)).toBe(true)
  })

  test('ranks one value labelled by x, with no split', () => {
    expect(topRowsProblem(widget({}))).toBeNull()
    expect(topRowsProblem(widget({ series: 'stage', y: 'deals' }))).toBe(
      'Top rows ranks whole bars; set Split by to None in Data to use it',
    )
    expect(topRowsProblem(widget({ y: ['won', 'lost'] }))).toBe(
      'Top rows ranks by one value; keep one in Data',
    )
    expect(topRowsProblem(widget({ x: undefined }))).toBe(
      'Top rows needs an X axis to label Other; pick one in Data',
    )
  })

  test('a limit already set can always be cleared', () => {
    expect(topRowsProblem(widget({ series: 'stage', limit: 5 }))).toBeNull()
  })

  test('a limit as typed is a whole number of 1 or more, an empty field all rows, anything else not one yet', () => {
    expect(parseLimit('5')).toBe(5)
    expect(parseLimit(' ')).toBeUndefined()
    expect(parseLimit('0')).toBeNull()
    expect(parseLimit('2.5')).toBeNull()
    expect(parseLimit('-')).toBeNull()
  })
})

describe('complete periods only', () => {
  const weeks = {
    grain: null,
    result: {
      columns: [{ name: 'week', type: 'VARCHAR', kind: 'string' as const }],
      rows: [{ week: '2026-10-19' }, { week: '2026-10-26' }],
    },
  }
  const owners = {
    grain: null,
    result: {
      columns: [{ name: 'owner', type: 'VARCHAR', kind: 'string' as const }],
      rows: [{ owner: 'Ada' }],
    },
  }

  test('is offered on bar, line and area charts over periods: a grain bound, or dates on the x axis; one already on stays, so it can be turned off', () => {
    const over = (type: WidgetType, data: Parameters<typeof offersCompletePeriods>[1]) =>
      offersCompletePeriods(widget({ type, x: undefined }), data)
    expect((['bar', 'line', 'area', 'pie', 'kpi'] as const).filter((type) => over(type, weeks))).toEqual([
      'bar',
      'line',
      'area',
    ])
    expect(over('bar', { grain: 'month', result: owners.result })).toBe(true)
    expect(over('bar', owners)).toBe(false)
    expect(offersCompletePeriods(widget({ completePeriodsOnly: true }), owners)).toBe(true)
  })

  test('without a grain the query bound, says the running period is drawn hatched and how to hide it', () => {
    expect(completePeriodsProblem(widget({}), { grain: 'week', result: null })).toBeNull()
    expect(completePeriodsProblem(widget({ x: 'week' }), weeks)).toBe(
      'This query makes its own weeks rather than taking them from a grain filter, so the running week is drawn hatched instead. To hide it, ask the agent to group by a grain filter.',
    )
    expect(completePeriodsProblem(widget({ x: 'owner' }), owners)).toBe(
      'This query makes its own periods rather than taking them from a grain filter, so the running period is drawn hatched instead. To hide it, ask the agent to group by a grain filter.',
    )
  })

  test('is no problem before the first run, nor while the setting is on, so it can be turned off', () => {
    expect(completePeriodsProblem(widget({}), undefined)).toBeNull()
    expect(completePeriodsProblem(widget({ completePeriodsOnly: true }), weeks)).toBeNull()
  })
})
