import { describe, expect, test } from 'bun:test'
import type { WidgetDef } from '~/lib/engine'
import {
  defaultFormat,
  inheritsWidgetNumbers,
  numberColumns,
  overrideSummary,
  ownNumbers,
  withColumnNumbers,
  withFormat,
} from './number-options'

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'bar',
  sql: '',
  ...overrides,
})

describe('withFormat', () => {
  test('keeps the unit of a plain number', () => {
    expect(withFormat({ unit: 'deals', decimals: 1 }, 'number')).toEqual({
      format: 'number',
      unit: 'deals',
      decimals: 1,
    })
  })

  test('drops the unit when the values become money or a share, which say what they count', () => {
    expect(withFormat({ format: 'number', unit: 'deals', decimals: 1 }, 'currency')).toEqual({
      format: 'currency',
      decimals: 1,
      unit: undefined,
    })
    expect(withFormat({ unit: 'deals' }, 'percent').unit).toBeUndefined()
  })
})

describe('defaultFormat', () => {
  test('a cohort prints shares until told otherwise, every other widget plain numbers', () => {
    expect(defaultFormat('cohort')).toBe('percent')
    expect(defaultFormat('pivot')).toBe('number')
    expect(defaultFormat('kpi')).toBe('number')
  })
})

describe('numberColumns', () => {
  test('offers each value column of a chart with several', () => {
    expect(numberColumns(widget({ y: ['won', 'rate'] }))).toEqual(['won', 'rate'])
  })

  test("offers none for one value column, which prints as the widget's options say", () => {
    expect(numberColumns(widget({ y: 'won' }))).toEqual([])
    expect(numberColumns(widget({ type: 'kpi' }))).toEqual([])
  })

  test('offers a lone value column that sets its own options, so they can be seen and cleared', () => {
    expect(numberColumns(widget({ y: 'won', columns: { won: { decimals: 1 } } }))).toEqual(['won'])
    expect(numberColumns(widget({ y: 'won', columns: { won: { label: 'Won' } } }))).toEqual([])
    expect(numberColumns(widget({ type: 'kpi', columns: { value: { compact: false } } }))).toEqual(['value'])
  })

  test("leaves a table's columns to its own settings", () => {
    expect(numberColumns(widget({ type: 'table', y: ['won', 'rate'] }))).toEqual([])
  })

  test('offers the x axis, y axis and bubble size of a scatter, which each print a different measure', () => {
    const scatter = widget({ type: 'scatter', x: 'days', y: 'amount' })
    expect(numberColumns(scatter)).toEqual(['days', 'amount'])
    expect(numberColumns({ ...scatter, size: 'seats' })).toEqual(['days', 'amount', 'seats'])
  })
})

describe('inheritsWidgetNumbers', () => {
  test("a scatter's widget options are its y axis's: its x axis and bubble size print on their own", () => {
    const scatter = widget({ type: 'scatter', x: 'days', y: 'amount', size: 'seats' })
    expect(inheritsWidgetNumbers(scatter, 'amount')).toBe(true)
    expect(inheritsWidgetNumbers(scatter, 'days')).toBe(false)
    expect(inheritsWidgetNumbers(scatter, 'seats')).toBe(false)
  })

  test("every value column of another chart prints as the widget's options say", () => {
    expect(inheritsWidgetNumbers(widget({ y: ['won', 'rate'] }), 'rate')).toBe(true)
  })
})

describe('ownNumbers', () => {
  test("is a column's number options without its other settings", () => {
    const columns = { rate: { label: 'Win rate', format: 'percent' as const, compact: false } }
    expect(ownNumbers(columns, 'rate')).toEqual({ format: 'percent', compact: false })
    expect(ownNumbers(columns, 'won')).toEqual({})
  })
})

describe('overrideSummary', () => {
  test("names what a column sets of its own, or says it prints as the widget's", () => {
    expect(overrideSummary({})).toBe('As the widget')
    expect(overrideSummary({ format: 'percent' })).toBe('Own format')
    expect(overrideSummary({ decimals: 1, format: 'percent' })).toBe('Own format and decimals')
    expect(overrideSummary({ unit: 'deals', compact: false, decimals: 0 })).toBe(
      'Own decimals, large numbers and unit',
    )
  })

  test('a column that does not follow the widget says how it prints with nothing set', () => {
    expect(overrideSummary({}, { inherits: false })).toBe('Plain number')
    expect(overrideSummary({ unit: 'days' }, { inherits: false })).toBe('Own unit')
  })
})

describe('withColumnNumbers', () => {
  test("sets a column's own number options beside its other settings", () => {
    const columns = { rate: { label: 'Win rate', color: 'chart-2' }, won: { format: 'currency' as const } }
    expect(withColumnNumbers(columns, 'rate', { format: 'percent', decimals: 1 })).toEqual({
      rate: { label: 'Win rate', color: 'chart-2', format: 'percent', decimals: 1 },
      won: { format: 'currency' },
    })
  })

  test("clearing an option takes it out, so the column follows the widget's again", () => {
    const columns = { rate: { label: 'Win rate', format: 'percent' as const, decimals: 1 } }
    expect(withColumnNumbers(columns, 'rate', { format: 'percent' })).toEqual({
      rate: { label: 'Win rate', format: 'percent' },
    })
  })

  test('a column left with nothing of its own goes, and so do the columns once none is left', () => {
    const columns = { rate: { decimals: 1 }, won: { label: 'Won' } }
    expect(withColumnNumbers(columns, 'rate', {})).toEqual({ won: { label: 'Won' } })
    expect(withColumnNumbers({ rate: { decimals: 1 } }, 'rate', {})).toBeUndefined()
    expect(withColumnNumbers(undefined, 'rate', { unit: 'deals' })).toEqual({ rate: { unit: 'deals' } })
  })
})
