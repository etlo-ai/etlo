import { describe, expect, test } from 'bun:test'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import {
  barLevel,
  canSearchTable,
  cellTone,
  effectiveTableTotal,
  filterTableRows,
  isEmptyCell,
  isHttpUrl,
  nextSort,
  nextSorts,
  sortRows,
  tableColumns,
  tableCellText,
  tableTotalText,
  DEFAULT_PAGE_SIZE,
  tablePage,
  tableTotals,
  totalsLabelColumn,
} from './table'

type Result = NonNullable<WidgetData['result']>

const widget: WidgetDef = {
  id: 'top_stories',
  title: 'Top stories',
  type: 'table',
  y: 'points',
  format: 'currency',
  columns: {
    title: { label: 'Title' },
    points: { style: 'bar' },
    num_comments: { label: 'Comments', style: 'heat', format: 'percent' },
  },
  sql: '',
}

const result: Result = {
  columns: [
    { name: 'title', type: 'VARCHAR', kind: 'string' },
    { name: 'points', type: 'BIGINT', kind: 'number' },
    { name: 'num_comments', type: 'BIGINT', kind: 'number' },
  ],
  rows: [
    { title: 'A', points: 300, num_comments: 40 },
    { title: 'B', points: 120, num_comments: null },
    { title: 'C', points: 60, num_comments: 10 },
  ],
}

describe('tableColumns', () => {
  test('each column carries its label, its format and its style', () => {
    const columns = tableColumns(widget, result)
    expect(columns.map((column) => column.label)).toEqual(['Title', 'Points', 'Comments'])
    expect(columns.map((column) => column.print.format)).toEqual([undefined, 'currency', 'percent'])
    expect(columns.map((column) => column.style)).toEqual([undefined, 'bar', 'heat'])
  })

  test("the widget's number options apply to its y columns, as its format does; other columns keep their own", () => {
    const counted = { ...widget, unit: 'pts', decimals: 1, columns: { num_comments: { unit: 'comments' } } }
    const columns = tableColumns(counted, result)
    expect(columns.map((column) => column.print.unit)).toEqual([undefined, 'pts', 'comments'])
    expect(columns.map((column) => column.print.decimals)).toEqual([undefined, 1, undefined])
  })

  test('a styled column has the range its scale runs over; nulls and sparklines are left out', () => {
    const withSpark: Result = {
      columns: [...result.columns, { name: 'trend', type: 'INTEGER[]', kind: 'other' }],
      rows: result.rows.map((r) => ({ ...r, trend: [1, 2, 3] })),
    }
    const columns = tableColumns(
      { ...widget, columns: { ...widget.columns, trend: { style: 'sparkline' } } },
      withSpark,
    )
    expect(columns.map((column) => column.range)).toEqual([
      null,
      { min: 60, max: 300 },
      { min: 10, max: 40 },
      null,
    ])
  })

  test('visible picks the columns shown and their order', () => {
    const columns = tableColumns({ ...widget, visible: ['num_comments', 'title'] }, result)
    expect(columns.map((column) => column.name)).toEqual(['num_comments', 'title'])
  })
})

describe('tableTotals', () => {
  test('sums numeric columns by default, leaves percent and non-numeric columns empty', () => {
    expect(tableTotals(result, tableColumns(widget, result))).toEqual([
      null,
      { value: 480, kind: 'sum' },
      null,
    ])
  })

  test('effectiveTableTotal defaults percent columns to none, other numbers to sum, and honors explicit overrides', () => {
    const columns = tableColumns(widget, result)
    expect(columns.map((column) => effectiveTableTotal(column))).toEqual(['none', 'sum', 'none'])
    const overridden = tableColumns(
      {
        ...widget,
        columns: {
          ...widget.columns,
          points: { ...widget.columns?.points, total: 'avg' },
          num_comments: { ...widget.columns?.num_comments, total: 'avg' },
        },
      },
      result,
    )
    expect(overridden.map((column) => effectiveTableTotal(column))).toEqual(['none', 'avg', 'avg'])
  })

  test('computes sum, avg, min, max, count, and none per column', () => {
    const numeric: Result = {
      columns: [
        { name: 'a', type: 'DOUBLE', kind: 'number' },
        { name: 'b', type: 'DOUBLE', kind: 'number' },
        { name: 'c', type: 'DOUBLE', kind: 'number' },
        { name: 'd', type: 'DOUBLE', kind: 'number' },
        { name: 'e', type: 'DOUBLE', kind: 'number' },
        { name: 'f', type: 'DOUBLE', kind: 'number' },
      ],
      rows: [
        { a: 10, b: 10, c: 10, d: 10, e: 10, f: 10 },
        { a: null, b: null, c: null, d: null, e: null, f: null },
        { a: 30, b: 30, c: 30, d: 30, e: 30, f: 30 },
      ],
    }
    const configured: WidgetDef = {
      id: 'aggs',
      title: 'Aggs',
      type: 'table',
      sql: '',
      columns: {
        a: { total: 'sum' },
        b: { total: 'avg' },
        c: { total: 'min' },
        d: { total: 'max' },
        e: { total: 'count' },
        f: { total: 'none' },
      },
    }
    expect(tableTotals(numeric, tableColumns(configured, numeric))).toEqual([
      { value: 40, kind: 'sum' },
      { value: 20, kind: 'avg' },
      { value: 10, kind: 'min' },
      { value: 30, kind: 'max' },
      { value: 2, kind: 'count' },
      null,
    ])
  })

  test('tableTotalText formats count as a plain integer even on currency or percent columns', () => {
    const columns = tableColumns(widget, result)
    const points = columns[1]!
    const comments = columns[2]!
    expect(tableTotalText(points, { value: 3, kind: 'count' }, 'USD')).toBe('3')
    expect(tableTotalText(comments, { value: 2, kind: 'count' }, 'USD')).toBe('2')
    expect(tableTotalText(points, { value: 160, kind: 'avg' }, 'USD')).toBe('$160')
    expect(tableTotalText(comments, { value: 0.25, kind: 'avg' }, 'USD')).toBe('25%')
  })

  test('a numeric column with no numbers has no total, except count which returns 0', () => {
    const empty = { ...result, rows: [{ title: 'A', points: null, num_comments: null }] }
    expect(tableTotals(empty, tableColumns(widget, empty))).toEqual([null, null, null])
    const countedWidget: WidgetDef = {
      ...widget,
      columns: {
        ...widget.columns,
        points: { ...widget.columns?.points, total: 'count' },
      },
    }
    const totals = tableTotals(empty, tableColumns(countedWidget, empty))
    expect(totals).toEqual([null, { value: 0, kind: 'count' }, null])
    expect(totalsLabelColumn(totals)).toBe(0)
    const onlyCounted = tableTotals(empty, tableColumns({ ...countedWidget, visible: ['points'] }, empty))
    expect(onlyCounted).toEqual([{ value: 0, kind: 'count' }])
    expect(totalsLabelColumn(onlyCounted)).toBe(-1)
  })

  test('totals line up with the columns shown, over every row', () => {
    const shown = tableColumns({ ...widget, visible: ['points', 'title'] }, result)
    expect(tableTotals(result, shown)).toEqual([{ value: 480, kind: 'sum' }, null])
  })

  test('"Total" goes in the first column without a total of its own, or nowhere when every column has one', () => {
    const cell = (value: number) => ({ value, kind: 'sum' as const })
    expect(totalsLabelColumn([null, cell(480), cell(50)])).toBe(0)
    expect(totalsLabelColumn([cell(480), null])).toBe(1)
    expect(totalsLabelColumn([cell(480), cell(50)])).toBe(-1)
  })
})

describe('sortRows', () => {
  test('numbers sort by value, text by its letters, and empty cells go last either way', () => {
    const rows = [
      { v: 10, t: 'b' },
      { v: null, t: null },
      { v: 2, t: 'a' },
      { v: 30, t: 'C' },
    ]
    expect(sortRows(rows, { column: 'v', direction: 'asc' }).map((r) => r.v)).toEqual([2, 10, 30, null])
    expect(sortRows(rows, { column: 'v', direction: 'desc' }).map((r) => r.v)).toEqual([30, 10, 2, null])
    expect(sortRows(rows, { column: 't', direction: 'asc' }).map((r) => r.t)).toEqual(['a', 'b', 'C', null])
  })

  test('without a sort the rows keep the query order, and the input is never reordered', () => {
    const rows = [{ v: 3 }, { v: 1 }]
    expect(sortRows(rows, null)).toEqual(rows)
    sortRows(rows, { column: 'v', direction: 'asc' })
    expect(rows.map((r) => r.v)).toEqual([3, 1])
  })
})

describe('nextSort', () => {
  test('a header click sorts numbers largest first and text from A, then flips, then goes back to the query', () => {
    expect(nextSort(null, 'amount', 'number')).toEqual({ column: 'amount', direction: 'desc' })
    expect(nextSort({ column: 'amount', direction: 'desc' }, 'amount', 'number')).toEqual({
      column: 'amount',
      direction: 'asc',
    })
    expect(nextSort({ column: 'amount', direction: 'asc' }, 'amount', 'number')).toBeNull()
    expect(nextSort(null, 'owner', 'string')).toEqual({ column: 'owner', direction: 'asc' })
  })

  test('clicking another header starts that column fresh', () => {
    expect(nextSort({ column: 'amount', direction: 'asc' }, 'owner', 'string')).toEqual({
      column: 'owner',
      direction: 'asc',
    })
  })
})

describe('cellTone', () => {
  const rules = [
    { below: 0, tone: 'bad' as const },
    { above: 0, below: 30, tone: 'warning' as const },
    { above: 100, tone: 'good' as const },
  ]

  test('the first rule that matches colors the cell', () => {
    expect(cellTone(-5, rules)).toBe('bad')
    expect(cellTone(12, rules)).toBe('warning')
    expect(cellTone(150, rules)).toBe('good')
  })

  test('a value no rule matches, or that is not a number, keeps the plain color', () => {
    expect(cellTone(50, rules)).toBeNull()
    expect(cellTone(0, rules)).toBeNull()
    expect(cellTone('n/a', rules)).toBeNull()
    expect(cellTone(5, undefined)).toBeNull()
  })
})

describe('tablePage', () => {
  test('a page is a slice of the rows, numbered from 1, and says where it is', () => {
    expect(tablePage(48, 1, 10)).toEqual({ page: 1, pages: 5, from: 0, to: 10 })
    expect(tablePage(48, 5, 10)).toEqual({ page: 5, pages: 5, from: 40, to: 48 })
  })

  test('a page past the end, as after the rows shrink, shows the last one', () => {
    expect(tablePage(12, 4, 10)).toEqual({ page: 2, pages: 2, from: 10, to: 12 })
  })

  test('without a page size a table pages by the default, so 5,000 rows draw one page', () => {
    expect(tablePage(5000, 1, undefined)).toEqual({ page: 1, pages: 100, from: 0, to: DEFAULT_PAGE_SIZE })
    expect(tablePage(48, 3, undefined)).toEqual({ page: 1, pages: 1, from: 0, to: 48 })
  })

  test('with no rows there is one empty page', () => {
    expect(tablePage(0, 1, 10)).toEqual({ page: 1, pages: 1, from: 0, to: 0 })
  })
})

describe('barLevel', () => {
  test('a bar runs from zero to the column’s highest value, so lengths compare', () => {
    const range = { min: 60, max: 300 }
    expect(barLevel(300, range)).toBe(1)
    expect(barLevel(60, range)).toBe(0.2)
    expect(barLevel(null, range)).toBeNull()
  })

  test('a negative value or a column of nothing above zero draws no bar', () => {
    expect(barLevel(-5, { min: -5, max: 10 })).toBe(0)
    expect(barLevel(-5, { min: -5, max: -1 })).toBeNull()
  })
})

describe('tableCellText', () => {
  const ledger: Result = {
    columns: [
      { name: 'amount', type: 'DECIMAL(10,2)', kind: 'number' },
      { name: 'payload', type: 'BLOB', kind: 'other' },
      { name: 'id', type: 'UUID', kind: 'other' },
      { name: 'due', type: 'TIME', kind: 'other' },
    ],
    rows: [{ amount: 12.5, payload: '\\x0aff', id: '550e8400-e29b-41d4-a716-446655440000', due: '07:15:00' }],
  }
  const shown = (table: WidgetDef) => {
    const columns = tableColumns(table, ledger)
    return columns.map((column) => tableCellText(column, ledger.rows[0]![column.name], 'USD'))
  }
  const plain: WidgetDef = { id: 'ledger', title: 'Ledger', type: 'table', sql: '' }

  test('a decimal shows the digits of its scale unless the widget sets decimals, bytes their length and first bytes', () => {
    expect(shown(plain)).toEqual([
      '12.50',
      '2 bytes · 0aff',
      '550e8400-e29b-41d4-a716-446655440000',
      '07:15:00',
    ])
    expect(shown({ ...plain, columns: { amount: { decimals: 0 } } })[0]).toBe('13')
    expect(shown({ ...plain, y: 'amount', format: 'currency' })[0]).toBe('$12.50')
  })

  test('null and undefined render as an em-dash', () => {
    const columns = tableColumns(plain, ledger)
    expect(tableCellText(columns[0]!, null, 'USD')).toBe('—')
    expect(tableCellText(columns[0]!, undefined, 'USD')).toBe('—')
    expect(isEmptyCell(null)).toBe(true)
    expect(isEmptyCell(undefined)).toBe(true)
    expect(isEmptyCell('')).toBe(false)
    expect(isEmptyCell(0)).toBe(false)
  })

  test('sparkline cells format parsed numeric series as comma-separated text for copy and search', () => {
    const sparkResult: Result = {
      columns: [{ name: 'trend', type: 'INTEGER[]', kind: 'other' }],
      rows: [{ trend: [10, 20, 30] }],
    }
    const sparkWidget: WidgetDef = {
      id: 'spark',
      title: 'Spark',
      type: 'table',
      sql: '',
      columns: { trend: { style: 'sparkline' } },
    }
    const [column] = tableColumns(sparkWidget, sparkResult)
    expect(tableCellText(column!, [10, 20, 30], 'USD')).toBe('10, 20, 30')
    expect(tableCellText(column!, '[4, 5, 6]', 'USD')).toBe('4, 5, 6')
    expect(tableCellText(column!, null, 'USD')).toBe('—')
  })
})

describe('multi-column sort', () => {
  test('Shift+click appends a secondary sort, flips it, then removes it without disturbing the primary sort', () => {
    const first = nextSorts([], 'region', 'string', false)
    expect(first).toEqual([{ column: 'region', direction: 'asc' }])

    const second = nextSorts(first, 'revenue', 'number', true)
    expect(second).toEqual([
      { column: 'region', direction: 'asc' },
      { column: 'revenue', direction: 'desc' },
    ])

    const flipped = nextSorts(second, 'revenue', 'number', true)
    expect(flipped).toEqual([
      { column: 'region', direction: 'asc' },
      { column: 'revenue', direction: 'asc' },
    ])

    const removed = nextSorts(flipped, 'revenue', 'number', true)
    expect(removed).toEqual([{ column: 'region', direction: 'asc' }])
  })

  test('normal click replaces a multi-sort with a single column sort', () => {
    const multi = [
      { column: 'region', direction: 'asc' as const },
      { column: 'revenue', direction: 'desc' as const },
    ]
    expect(nextSorts(multi, 'region', 'string', false)).toEqual([{ column: 'region', direction: 'asc' }])
    expect(nextSorts(multi, 'plan', 'string', false)).toEqual([{ column: 'plan', direction: 'asc' }])
  })

  test('sortRows breaks ties using secondary sorts in order', () => {
    const rows = [
      { region: 'US', revenue: 100 },
      { region: 'EMEA', revenue: 50 },
      { region: 'US', revenue: 300 },
      { region: 'EMEA', revenue: 200 },
    ]
    expect(
      sortRows(rows, [
        { column: 'region', direction: 'asc' },
        { column: 'revenue', direction: 'desc' },
      ]),
    ).toEqual([
      { region: 'EMEA', revenue: 200 },
      { region: 'EMEA', revenue: 50 },
      { region: 'US', revenue: 300 },
      { region: 'US', revenue: 100 },
    ])
  })
})

describe('table search and URL detection', () => {
  test('search is offered only when a table has more than 10 rows', () => {
    expect(canSearchTable(0)).toBe(false)
    expect(canSearchTable(10)).toBe(false)
    expect(canSearchTable(11)).toBe(true)
  })

  test('filterTableRows matches formatted text case-insensitively across visible columns only', () => {
    const columns = tableColumns({ ...widget, visible: ['title', 'points'] }, result)
    expect(filterTableRows(result.rows, columns, '', 'USD')).toHaveLength(3)
    expect(filterTableRows(result.rows, columns, '  b ', 'USD').map((r) => r.title)).toEqual(['B'])
    expect(filterTableRows(result.rows, columns, '$300', 'USD').map((r) => r.title)).toEqual(['A'])
    expect(filterTableRows(result.rows, columns, '40', 'USD')).toEqual([])
    expect(filterTableRows(result.rows, columns, '—', 'USD')).toEqual([])
  })

  test('isHttpUrl recognizes http and https URLs only', () => {
    expect(isHttpUrl('https://etlo.dev/docs')).toBe(true)
    expect(isHttpUrl('http://example.com?a=1')).toBe(true)
    expect(isHttpUrl('javascript:alert(1)')).toBe(false)
    expect(isHttpUrl('ftp://files.example.com')).toBe(false)
    expect(isHttpUrl('not a url')).toBe(false)
    expect(isHttpUrl('https://example.com has spaces')).toBe(false)
    expect(isHttpUrl(42)).toBe(false)
  })
})
