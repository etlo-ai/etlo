import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef, WidgetType } from '~/lib/engine'
import { drawsSeveralSeries, offeredTypes, retype, takes } from './chart-style'

const bar: WidgetDef = {
  id: 'by_owner',
  title: 'Pipeline by owner',
  type: 'bar',
  x: 'owner',
  y: 'pipeline',
  sql: 'select owner, sum(amount) as pipeline from deals group by 1',
}

const columns = (...names: string[]) =>
  names.map((name) => ({ name, type: 'VARCHAR', kind: 'string' as const }))

describe('switching a widget to another type', () => {
  test("writes the type and drops the options the new type doesn't take, which the engine would refuse", () => {
    const stacked: WidgetDef = {
      ...bar,
      stacked: 'percent',
      orientation: 'horizontal',
      limit: 5,
      labels: true,
    }
    expect(retype(stacked, 'line')).toEqual({
      type: 'line',
      stacked: undefined,
      orientation: undefined,
      limit: undefined,
    })
    expect(retype({ ...bar, type: 'line', curve: 'step' }, 'area')).toEqual({ type: 'area' })
  })

  test("keeps a goal line and the value axis's bounds, which the engine doesn't refuse on another type", () => {
    const goal: WidgetDef = { ...bar, referenceLines: [{ value: 10, label: 'Goal' }], yAxis: { max: 20 } }
    expect(retype(goal, 'table')).toEqual({ type: 'table' })
  })

  test("drops a table's column style, total and rules, and a combo's marks, leaving each column's other settings", () => {
    const table: WidgetDef = {
      ...bar,
      type: 'table',
      pageSize: 20,
      columns: {
        pipeline: { label: 'Pipeline', style: 'bar', total: 'avg', rules: [{ below: 0, tone: 'bad' }] },
        owner: { style: 'heat', total: 'none' },
      },
    }
    expect(retype(table, 'bar')).toEqual({
      type: 'bar',
      pageSize: undefined,
      columns: { pipeline: { label: 'Pipeline' } },
    })
    const combo: WidgetDef = { ...bar, columns: { pipeline: { mark: 'line', axis: 'right' } } }
    expect(retype(combo, 'area')).toEqual({ type: 'area', columns: undefined })
  })

  test("drops a scatter's bubble size and point label where no other type draws them", () => {
    const scatter: WidgetDef = { ...bar, type: 'scatter', x: 'days', size: 'seats', label: 'company' }
    expect(retype(scatter, 'bar')).toStrictEqual({ type: 'bar', size: undefined, label: undefined })
    expect(retype(scatter, 'cohort')).toStrictEqual({ type: 'cohort', label: undefined })
  })

  test('a cohort and a pivot hand each other their heat scale and summary row', () => {
    const cohort: WidgetDef = { ...bar, type: 'cohort', series: 'period', size: 'signups', heat: false }
    expect(retype(cohort, 'pivot')).toStrictEqual({ type: 'pivot', size: undefined })
    expect(retype({ ...bar, type: 'pivot', totals: false }, 'cohort')).toStrictEqual({ type: 'cohort' })
    expect(retype(cohort, 'line')).toStrictEqual({ type: 'line', heat: undefined, size: undefined })
  })

  test('strips legend, missing, donut, xAxis, and column dashed when switching to incompatible types', () => {
    const styledLine: WidgetDef = {
      ...bar,
      type: 'line',
      legend: 'right',
      missing: 'connect',
      xAxis: { label: 'Month' },
      columns: { pipeline: { dashed: true, label: 'Pipeline' } },
    }
    expect(retype(styledLine, 'area')).toEqual({ type: 'area' })
    expect(retype(styledLine, 'bar')).toEqual({
      type: 'bar',
      missing: undefined,
      columns: { pipeline: { label: 'Pipeline' } },
    })
    expect(retype(styledLine, 'pie')).toEqual({
      type: 'pie',
      missing: undefined,
      xAxis: undefined,
      columns: { pipeline: { label: 'Pipeline' } },
    })
    expect(retype(styledLine, 'table')).toEqual({
      type: 'table',
      legend: undefined,
      missing: undefined,
      xAxis: undefined,
      columns: { pipeline: { label: 'Pipeline' } },
    })

    const pie: WidgetDef = { ...bar, type: 'pie', donut: false, legend: 'none' }
    expect(retype(pie, 'bar')).toEqual({ type: 'bar', donut: undefined })

    const comboBar: WidgetDef = {
      ...bar,
      type: 'bar',
      columns: { pipeline: { mark: 'line', dashed: true } },
    }
    expect(retype(comboBar, 'line')).toEqual({ type: 'line' })
  })
})

describe('the options a type takes', () => {
  test('stacking on bars and areas, direction on bars, the line on lines and areas', () => {
    expect(['bar', 'area', 'line'].map((type) => takes(type as WidgetType, 'stacked'))).toEqual([
      true,
      true,
      false,
    ])
    expect(takes('bar', 'orientation')).toBe(true)
    expect(takes('line', 'orientation')).toBe(false)
    expect(takes('area', 'curve')).toBe(true)
    expect(takes('bar', 'curve')).toBe(false)
  })

  test('values printed on charts and pies; goal lines and the value axis on charts only', () => {
    expect(takes('pie', 'labels')).toBe(true)
    expect(takes('table', 'labels')).toBe(false)
    expect(takes('line', 'referenceLines')).toBe(true)
    expect(takes('pie', 'referenceLines')).toBe(false)
    expect(takes('pie', 'yAxis')).toBe(false)
  })

  test('a scatter prints point labels and takes goal lines and a value axis, as a chart does', () => {
    expect(takes('scatter', 'labels')).toBe(true)
    expect(takes('scatter', 'referenceLines')).toBe(true)
    expect(takes('scatter', 'yAxis')).toBe(true)
    expect(takes('scatter', 'stacked')).toBe(false)
  })

  test('a heat scale on pivots and cohorts; a summary row on those and on tables', () => {
    expect(['pivot', 'cohort', 'table'].map((type) => takes(type as WidgetType, 'heat'))).toEqual([
      true,
      true,
      false,
    ])
    expect(['pivot', 'cohort', 'table', 'bar'].map((type) => takes(type as WidgetType, 'totals'))).toEqual([
      true,
      true,
      true,
      false,
    ])
  })
})

describe('the types offered', () => {
  const data = (types: WidgetType[] | undefined) => ({ types }) as WidgetData

  test("are the ones the engine says the rows can draw, with the widget's own type among them", () => {
    expect(offeredTypes(bar, data(['bar', 'line', 'pie']))).toEqual(['bar', 'line', 'pie'])
    expect(offeredTypes({ ...bar, type: 'pie' }, data(['bar', 'line']))).toEqual(['bar', 'line', 'pie'])
  })

  test('are only its own type until the draft has run', () => {
    expect(offeredTypes(bar, undefined)).toEqual(['bar'])
    expect(offeredTypes(bar, data(undefined))).toEqual(['bar'])
  })
})

describe('whether a chart draws several series, so stacking changes anything', () => {
  test('a split column or several y columns do; one y does not', () => {
    expect(drawsSeveralSeries({ ...bar, series: 'stage' }, columns('owner', 'stage', 'pipeline'))).toBe(true)
    expect(drawsSeveralSeries({ ...bar, y: ['won', 'lost'] }, columns('owner', 'won', 'lost'))).toBe(true)
    expect(drawsSeveralSeries(bar, columns('owner', 'pipeline'))).toBe(false)
  })

  test('without a y, every column but x is a series', () => {
    const unset = { ...bar, y: undefined }
    expect(drawsSeveralSeries(unset, columns('owner', 'won', 'lost'))).toBe(true)
    expect(drawsSeveralSeries(unset, columns('owner', 'pipeline'))).toBe(false)
  })
})
