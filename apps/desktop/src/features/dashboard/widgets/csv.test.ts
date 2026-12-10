import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { csvCell, csvFilename, widgetCsv } from './csv'

type Result = NonNullable<WidgetData['result']>

describe('csvCell', () => {
  test('escapes commas, quotes, and newlines per RFC 4180', () => {
    expect(csvCell('plain')).toBe('plain')
    expect(csvCell(42)).toBe('42')
    expect(csvCell(null)).toBe('')
    expect(csvCell(undefined)).toBe('')
    expect(csvCell('a, b')).toBe('"a, b"')
    expect(csvCell('say "hi"')).toBe('"say ""hi"""')
    expect(csvCell('line1\nline2')).toBe('"line1\nline2"')
    expect(csvCell('line1\r\nline2')).toBe('"line1\r\nline2"')
    expect(csvCell(new Date('2026-11-30T10:00:00.000Z'))).toBe('2026-11-30T10:00:00.000Z')
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"')
  })
})

describe('widgetCsv', () => {
  const result: Result = {
    columns: [
      { name: 'customer', type: 'VARCHAR', kind: 'string' },
      { name: 'notes', type: 'VARCHAR', kind: 'string' },
      { name: 'revenue', type: 'DOUBLE', kind: 'number' },
    ],
    rows: [
      { customer: 'Acme, Inc.', notes: 'Said "yes"\ntoday', revenue: 1200 },
      { customer: 'Beta', notes: null, revenue: 3500 },
    ],
  }

  const widget: WidgetDef = {
    id: 'top_customers',
    title: 'Top customers',
    type: 'table',
    columns: {
      customer: { label: 'Customer' },
      revenue: { label: 'Revenue (USD)' },
    },
    sql: '',
  }

  test('generates RFC 4180 CSV with labels and escaped values', () => {
    expect(widgetCsv(widget, result)).toBe(
      'Customer,notes,Revenue (USD)\r\n"Acme, Inc.","Said ""yes""\ntoday",1200\r\nBeta,,3500',
    )
  })

  test('respects visible column order and active table sort', () => {
    const visibleWidget: WidgetDef = { ...widget, visible: ['revenue', 'customer'] }
    expect(widgetCsv(visibleWidget, result, { sorts: [{ column: 'revenue', direction: 'desc' }] })).toBe(
      'Revenue (USD),Customer\r\n3500,Beta\r\n1200,"Acme, Inc."',
    )
  })

  test('builds safe filenames from widget ids', () => {
    expect(csvFilename('top_customers')).toBe('top_customers.csv')
    expect(csvFilename('rev / Q4: 2026')).toBe('rev-Q4-2026.csv')
    expect(csvFilename('   ')).toBe('widget.csv')
  })
})
