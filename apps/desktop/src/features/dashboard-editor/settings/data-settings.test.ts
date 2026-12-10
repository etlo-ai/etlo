import { describe, expect, test } from 'bun:test'
import type { Result } from '~/features/dashboard/widgets/chart-series'
import type { ColumnKind, WidgetDef } from '~/lib/engine'
import { columnChoices, dataRoles, drawnWidget, rolePatch, type ColumnRole } from './data-settings'

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'bar',
  sql: 'select 1',
  ...overrides,
})

const result = (columns: Record<string, ColumnKind>, rows: Result['rows'] = []): Result => ({
  columns: Object.entries(columns).map(([name, kind]) => ({ name, type: kind.toUpperCase(), kind })),
  rows,
})

const deals = result({ month: 'string', owner: 'string', won: 'number', lost: 'number' })

const problems = (w: WidgetDef, role: ColumnRole, rows: Result = deals) =>
  Object.fromEntries(columnChoices(w, rows, role).map((choice) => [choice.name, choice.problem]))

describe('the roles a widget offers in Data', () => {
  test('charts take an x axis, values and a split; a pie its slices and one value', () => {
    expect(dataRoles('bar').map(({ role, label, multiple }) => [role, label, multiple])).toEqual([
      ['x', 'X axis', false],
      ['y', 'Values', true],
      ['series', 'Split by', false],
    ])
    expect(dataRoles('pie').map(({ role, label }) => [role, label])).toEqual([
      ['x', 'Slices'],
      ['y', 'Value'],
    ])
    expect(dataRoles('pivot').map(({ label }) => label)).toEqual(['Rows', 'Columns', 'Cells'])
  })

  test('a KPI and a table pick no columns here: the query names a KPI value, and a table shows them all', () => {
    expect(dataRoles('kpi')).toEqual([])
    expect(dataRoles('table')).toEqual([])
  })

  test('a scatter takes two axes, then a split, a bubble size and a point label it can do without', () => {
    expect(dataRoles('scatter').map(({ role, label, optional }) => [role, label, optional])).toEqual([
      ['x', 'X axis', false],
      ['y', 'Y axis', false],
      ['series', 'Split by', true],
      ['size', 'Bubble size', true],
      ['label', 'Point label', true],
    ])
  })

  test('a cohort takes its rows, periods and one value, then a cohort size it can do without', () => {
    expect(dataRoles('cohort').map(({ role, label, optional }) => [role, label, optional])).toEqual([
      ['x', 'Cohort', false],
      ['series', 'Period', false],
      ['y', 'Value', false],
      ['size', 'Cohort size', true],
    ])
  })

  test('a chart can do without its split, a pivot cannot do without its columns', () => {
    expect(dataRoles('bar').map(({ optional }) => optional)).toEqual([false, false, true])
    expect(dataRoles('pivot').map(({ optional }) => optional)).toEqual([false, false, false])
  })
})

describe("a column's fit for a role", () => {
  test('lists every column of the result with its kind, in the order the query returns them', () => {
    expect(columnChoices(widget({}), deals, 'x').map(({ name, kind }) => [name, kind])).toEqual([
      ['month', 'string'],
      ['owner', 'string'],
      ['won', 'number'],
      ['lost', 'number'],
    ])
  })

  test('a value must be a number, and says what the column holds instead', () => {
    expect(problems(widget({ x: 'month', y: 'won' }), 'y')).toEqual({
      month: 'Used as the X axis',
      owner: 'owner holds text; a value is a number',
      won: null,
      lost: null,
    })
  })

  test('a column already used in another role says which', () => {
    const split = widget({ x: 'month', y: 'won', series: 'owner' })
    expect(problems(split, 'x')).toMatchObject({ owner: 'Used as Split by', won: 'Used as Values' })
    expect(problems(split, 'series')).toMatchObject({ month: 'Used as the X axis', won: 'Used as Values' })
  })

  test('with a split, a chart draws one value, so adding another says to drop the split', () => {
    expect(problems(widget({ x: 'month', y: 'won', series: 'owner' }), 'y')).toMatchObject({
      won: null,
      lost: 'Split by draws one value; set Split by to None to add another',
    })
  })

  test('a split needs one value, no top rows, and few enough values to keep apart', () => {
    expect(problems(widget({ x: 'month', y: ['won', 'lost'] }), 'series').owner).toBe(
      'Split by takes one value; keep one in Values first',
    )
    expect(problems(widget({ x: 'month', y: 'won', limit: 5 }), 'series').owner).toBe(
      'Top rows ranks whole bars; clear it in Behaviour to split',
    )
    const owners = Array.from({ length: 13 }, (_, i) => ({
      month: '2026-01',
      owner: `o${i}`,
      won: 1,
      lost: 0,
    }))
    expect(problems(widget({ x: 'month', y: 'won' }), 'series', { ...deals, rows: owners }).owner).toBe(
      'owner has 13 values; Split by keeps to 12',
    )
  })

  test("a scatter's x axis and bubble size take a number; its point label takes any column", () => {
    const scatter = widget({ type: 'scatter', x: 'won', y: 'lost' })
    expect(problems(scatter, 'x')).toEqual({
      month: 'month holds text; X axis takes a number',
      owner: 'owner holds text; X axis takes a number',
      won: null,
      lost: 'Used as the Y axis',
    })
    expect(problems(scatter, 'size')).toEqual({
      month: 'month holds text; Bubble size takes a number',
      owner: 'owner holds text; Bubble size takes a number',
      won: 'Used as the X axis',
      lost: 'Used as the Y axis',
    })
    expect(problems(scatter, 'label')).toMatchObject({ month: null, owner: null })
  })

  test('a cohort keeps apart up to 24 periods, twice what a split does', () => {
    const retention = result({ cohort: 'date', period: 'number', retained: 'number', signups: 'number' })
    const periods = (count: number) =>
      Array.from({ length: count }, (_, period) => ({
        cohort: '2026-01-01',
        period,
        retained: 1,
        signups: 9,
      }))
    const cohort = widget({ type: 'cohort', x: 'cohort', y: 'retained' })
    expect(problems(cohort, 'series', { ...retention, rows: periods(24) }).period).toBeNull()
    expect(problems(cohort, 'series', { ...retention, rows: periods(25) }).period).toBe(
      'period has 25 values; Period keeps to 24',
    )
    expect(problems({ ...cohort, series: 'period' }, 'size', retention)).toEqual({
      cohort: 'Used as the cohort',
      period: 'Used as the period',
      retained: 'Used as the value',
      signups: null,
    })
  })
})

describe('picking a column for a role', () => {
  test('writes the role and leaves the columns alone when no bar-or-line or axis choice goes stale', () => {
    const labelled = widget({ x: 'month', y: 'won', columns: { won: { label: 'Won' } } })
    expect(rolePatch(labelled, 'series', 'owner')).toStrictEqual({ series: 'owner' })
    expect(rolePatch(labelled, 'y', ['won', 'lost'])).toStrictEqual({ y: ['won', 'lost'] })
  })

  test('taking a value off drops its bar-or-line and right-axis choice, which the engine refuses there', () => {
    const combo = widget({
      x: 'month',
      y: ['won', 'lost'],
      columns: { lost: { mark: 'line', axis: 'right', label: 'Lost' }, won: { color: 'chart-2' } },
    })
    expect(rolePatch(combo, 'y', 'won')).toStrictEqual({
      y: 'won',
      columns: { lost: { label: 'Lost' }, won: { color: 'chart-2' } },
    })
  })

  test('a split drops every bar-or-line and right-axis choice: a split chart draws one value', () => {
    const combo = widget({ x: 'month', y: 'won', columns: { won: { axis: 'right' } } })
    expect(rolePatch(combo, 'series', 'owner')).toStrictEqual({ series: 'owner', columns: undefined })
  })
})

describe('the columns a widget draws', () => {
  test('an unset x is the first column and unset values every other column, as the chart draws them', () => {
    const drawn = drawnWidget(widget({}), deals)
    expect([drawn.x, drawn.y]).toEqual(['month', ['owner', 'won', 'lost']])
    expect(drawnWidget(widget({ x: 'owner', y: 'won' }), deals)).toMatchObject({ x: 'owner', y: 'won' })
  })

  test('a KPI or a table is drawn as it is', () => {
    expect(drawnWidget(widget({ type: 'kpi' }), deals)).toEqual(widget({ type: 'kpi' }))
  })
})
