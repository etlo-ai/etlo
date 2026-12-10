import { describe, expect, test } from 'bun:test'
import type { WidgetDef } from '~/lib/engine'
import { columnLabel, columnList, withColumn, withDropped, withMoved, withShown } from './table-columns'

const table = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'stalled_deals',
  title: 'Stalled deals',
  type: 'table',
  sql: '',
  ...overrides,
})

const NAMES = ['deal', 'company', 'owner', 'amount', 'days_idle']

describe('columnList', () => {
  test('lists every column in query order when the table sets no visible columns', () => {
    expect(columnList(table({}), NAMES)).toEqual([
      { name: 'deal', shown: true },
      { name: 'company', shown: true },
      { name: 'owner', shown: true },
      { name: 'amount', shown: true },
      { name: 'days_idle', shown: true },
    ])
  })

  test('puts the shown columns first in their order, then the hidden ones in query order', () => {
    const list = columnList(table({ visible: ['amount', 'deal'] }), NAMES)
    expect(list).toEqual([
      { name: 'amount', shown: true },
      { name: 'deal', shown: true },
      { name: 'company', shown: false },
      { name: 'owner', shown: false },
      { name: 'days_idle', shown: false },
    ])
  })

  test('leaves out a visible column the result no longer has', () => {
    expect(columnList(table({ visible: ['gone', 'deal'] }), ['deal', 'owner'])).toEqual([
      { name: 'deal', shown: true },
      { name: 'owner', shown: false },
    ])
  })
})

describe('columnLabel', () => {
  test("names a column as the table's header does: its label, or its name made readable", () => {
    const widget = table({ columns: { days_idle: { label: 'Idle' } } })
    expect(columnLabel(widget, 'days_idle')).toBe('Idle')
    expect(columnLabel(widget, 'deal')).toBe('Deal')
  })
})

describe('withShown', () => {
  test('hiding a column lists the others, in their order', () => {
    expect(withShown(table({}), NAMES, 'company', false)).toEqual(['deal', 'owner', 'amount', 'days_idle'])
  })

  test('showing a hidden column puts it at the end', () => {
    expect(withShown(table({ visible: ['amount', 'deal'] }), NAMES, 'owner', true)).toEqual([
      'amount',
      'deal',
      'owner',
    ])
  })

  test('showing every column in query order again leaves visible out, as the file had it', () => {
    const hidden = table({ visible: ['deal', 'company', 'owner', 'amount'] })
    expect(withShown(hidden, NAMES, 'days_idle', true)).toBeUndefined()
  })
})

describe('withMoved', () => {
  test('moves a shown column one place up or down among the shown ones', () => {
    expect(withMoved(table({}), NAMES, 'amount', -1)).toEqual([
      'deal',
      'company',
      'amount',
      'owner',
      'days_idle',
    ])
    expect(withMoved(table({ visible: ['amount', 'deal'] }), NAMES, 'amount', 1)).toEqual(['deal', 'amount'])
  })

  test('keeps a column at the edge where it is', () => {
    expect(withMoved(table({ visible: ['amount', 'deal'] }), NAMES, 'amount', -1)).toEqual(['amount', 'deal'])
  })
})

describe('withDropped', () => {
  test('a drag over the whole list keeps the shown columns in their new order, the hidden ones aside', () => {
    const widget = table({ visible: ['deal', 'amount'] })
    expect(withDropped(widget, NAMES, ['amount', 'deal', 'company', 'owner', 'days_idle'])).toEqual([
      'amount',
      'deal',
    ])
  })

  test('a shown column dropped among the hidden ones ends the shown ones', () => {
    const widget = table({ visible: ['deal', 'amount'] })
    expect(withDropped(widget, NAMES, ['amount', 'company', 'deal', 'owner', 'days_idle'])).toEqual([
      'amount',
      'deal',
    ])
  })
})

describe('withColumn', () => {
  test("sets one of a column's options, keeping what else it and the others set", () => {
    const columns = { days_idle: { unit: 'days' }, amount: { style: 'bar' as const } }
    expect(withColumn(columns, 'days_idle', { label: 'Idle' })).toEqual({
      days_idle: { unit: 'days', label: 'Idle' },
      amount: { style: 'bar' },
    })
  })

  test('takes an option out when it is cleared, and the column and columns once they are empty', () => {
    expect(withColumn({ deal: { label: 'Deal' } }, 'deal', { label: undefined })).toBeUndefined()
    const two = { deal: { label: 'Deal' }, owner: { label: 'Rep' } }
    expect(withColumn(two, 'deal', { label: undefined })).toEqual({ owner: { label: 'Rep' } })
  })
})
