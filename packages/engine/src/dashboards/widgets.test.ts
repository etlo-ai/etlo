import { expect, test } from 'bun:test'
import type { QueryResult, WidgetDef } from '../shared/types.ts'
import { parseDay } from '@etlo/calendar'
import { widgetProblem } from './widget-validation.ts'
import { dropOpenBucket } from './widget-shaping.ts'

const result = (columns: string[], rows: Record<string, unknown>[] = []): QueryResult => ({
  columns: columns.map((name) => ({ name, type: 'VARCHAR', kind: 'string' })),
  rows,
})

const widget = (overrides: Partial<WidgetDef>): WidgetDef => ({
  id: 'w',
  title: 'W',
  type: 'bar',
  sql: '',
  ...overrides,
})

test('accepts long-format series charts', () => {
  const rows = ['a', 'b', 'c'].flatMap((owner) =>
    ['2026-Q1', '2026-Q2'].map((quarter) => ({ quarter, owner, rate: 0.4 })),
  )
  expect(
    widgetProblem(
      widget({ type: 'line', x: 'quarter', y: 'rate', series: 'owner' }),
      result(['quarter', 'owner', 'rate'], rows),
    ),
  ).toBeNull()
})

test('series needs exactly one y and a manageable number of values', () => {
  const columns = ['x', 'owner', 'a', 'b']
  expect(widgetProblem(widget({ x: 'x', y: ['a', 'b'], series: 'owner' }), result(columns))).toBe(
    'With series, set exactly one y column',
  )
  const many = Array.from({ length: 20 }, (_, i) => ({ x: 1, owner: `o${i}`, a: 1 }))
  expect(widgetProblem(widget({ x: 'x', y: 'a', series: 'owner' }), result(columns, many))).toContain(
    'has 20 values',
  )
})

test('pies need one label and one value column, and few slices', () => {
  expect(widgetProblem(widget({ type: 'pie', x: 'stage' }), result(['stage', 'n']))).toContain('single y')
  const slices = Array.from({ length: 13 }, (_, i) => ({ stage: `s${i}`, n: 1 }))
  expect(
    widgetProblem(widget({ type: 'pie', x: 'stage', y: 'n' }), result(['stage', 'n'], slices)),
  ).toContain('13 slices')
  const split = [{ stage: 'won', owner: 'Ada', n: 1 }]
  expect(
    widgetProblem(
      widget({ type: 'pie', x: 'stage', y: 'n', series: 'owner' }),
      result(['stage', 'owner', 'n'], split),
    ),
  ).toBe('series does not apply to pies (one slice per row); drop series or split the slices in SQL')
})

test('options only apply to chart types that support them', () => {
  const columns = result(['x', 'y'])
  expect(widgetProblem(widget({ type: 'line', x: 'x', y: 'y', stacked: true }), columns)).toContain(
    'stacked only applies',
  )
  expect(
    widgetProblem(widget({ type: 'area', x: 'x', y: 'y', orientation: 'horizontal' }), columns),
  ).toContain('orientation only applies')
  expect(widgetProblem(widget({ type: 'bar', x: 'x', y: 'y', curve: 'step' }), columns)).toContain(
    'curve only applies',
  )
  expect(
    widgetProblem(widget({ type: 'area', x: 'x', y: 'y', stacked: 'percent', curve: 'step' }), columns),
  ).toBeNull()
})

test("a value axis's lower bound is below its upper one", () => {
  const columns = result(['x', 'y'])
  const bounded = (yAxis: WidgetDef['yAxis']) => widgetProblem(widget({ x: 'x', y: 'y', yAxis }), columns)
  expect(bounded({ min: 0, max: 1 })).toBeNull()
  expect(bounded({ max: 100 })).toBeNull()
  expect(bounded({ min: 100, max: 50 })).toBe('yAxis min 100 must be below max 50, or leave one of them out')
  expect(bounded({ min: 5, max: 5 })).toBe('yAxis min 5 must be below max 5, or leave one of them out')
})

test('a palette is one of the known sets, on any type of widget', () => {
  const columns = result(['x', 'y'])
  expect(widgetProblem(widget({ x: 'x', y: 'y', palette: 'ocean' }), columns)).toBeNull()
  expect(widgetProblem(widget({ type: 'table', palette: 'mono' }), columns)).toBeNull()
  const unknown = { ...widget({ x: 'x', y: 'y' }), palette: 'rainbow' } as unknown as WidgetDef
  expect(widgetProblem(unknown, columns)).toBe(
    'palette "rainbow" is not one of: default, ocean, sunset, forest, mono, neon',
  )
})

test('colors must be theme colors or plain CSS colors', () => {
  const columns = result(['x', 'y'])
  for (const color of ['chart-2', '#16a34a', 'green', 'oklch(0.7 0.15 150)']) {
    expect(widgetProblem(widget({ x: 'x', y: 'y', columns: { won: { color } } }), columns)).toBeNull()
  }
  expect(
    widgetProblem(
      widget({ x: 'x', y: 'y', columns: { won: { color: 'red; } body { display: none' } } }),
      columns,
    ),
  ).toContain('must be chart-1')
})

test('the open bucket is read from the bound column, then x, then the first column', () => {
  const today = parseDay('2026-10-22')!
  const rows = [
    { label: 'a', ts: '2026-09-01 00:00:00', bucket: '2026-10-01 00:00:00', events: 1 },
    { label: 'b', ts: '2026-10-01 00:00:00', bucket: '2026-09-01 00:00:00', events: 2 },
  ]
  const columns = ['label', 'ts', 'bucket', 'events']
  const closed = (bucketing: Parameters<typeof dropOpenBucket>[1]) =>
    dropOpenBucket(result(columns, rows), bucketing, today).rows.map((row) => row.label)
  expect(closed({ grain: 'month', column: 'ts', x: 'label' })).toEqual(['a'])
  expect(closed({ grain: 'month', column: 'occurred_at', x: 'bucket' })).toEqual(['b'])
  expect(closed({ grain: 'month', column: null, x: null })).toEqual(['a', 'b'])
  expect(
    dropOpenBucket(
      result(['bucket'], [{ bucket: '2026-10-01' }]),
      { grain: 'month', column: null, x: null },
      today,
    ).rows,
  ).toEqual([])
})

test('reports missing columns with what the query returned', () => {
  expect(widgetProblem(widget({ x: 'owner', y: 'total' }), result(['owner', 'pipeline']))).toBe(
    'Column "total" is not in the result (got: owner, pipeline)',
  )
  expect(widgetProblem(widget({ type: 'kpi' }), result(['n']))).toContain('column named "value"')
})

test('mark and axis draw a column as the other mark on a second axis of bar and line charts', () => {
  const columns = result(['month', 'volume', 'rate'])
  const combo = {
    volume: { mark: 'bar' as const },
    rate: { mark: 'line' as const, axis: 'right' as const },
  }
  expect(
    widgetProblem(widget({ type: 'bar', x: 'month', y: ['volume', 'rate'], columns: combo }), columns),
  ).toBeNull()
  expect(
    widgetProblem(widget({ type: 'line', x: 'month', y: ['volume', 'rate'], columns: combo }), columns),
  ).toBeNull()
})

test('mark and axis are refused on other types and on series charts', () => {
  const columns = result(['x', 'owner', 'y'])
  for (const type of ['area', 'pie', 'kpi', 'table'] as const) {
    expect(widgetProblem(widget({ type, x: 'x', y: 'y', columns: { y: { mark: 'line' } } }), columns)).toBe(
      'columns.y.mark only applies to bar and line charts',
    )
    expect(widgetProblem(widget({ type, x: 'x', y: 'y', columns: { y: { axis: 'right' } } }), columns)).toBe(
      'columns.y.axis only applies to bar and line charts',
    )
  }
  expect(
    widgetProblem(widget({ x: 'x', y: 'y', series: 'owner', columns: { y: { mark: 'line' } } }), columns),
  ).toBe('columns.y.mark does not apply with series (one y per series); drop series or mark')
  expect(
    widgetProblem(widget({ x: 'x', y: 'y', series: 'owner', columns: { y: { axis: 'right' } } }), columns),
  ).toBe('columns.y.axis does not apply with series (one y per series); drop series or axis')
})

test('mark and axis belong to y columns only', () => {
  const columns = result(['month', 'volume', 'rate'])
  expect(
    widgetProblem(
      widget({ type: 'bar', x: 'month', y: ['volume', 'rate'], columns: { month: { axis: 'right' } } }),
      columns,
    ),
  ).toBe('columns.month.axis only applies to y columns')
  expect(
    widgetProblem(
      widget({ type: 'line', x: 'month', y: 'volume', columns: { rate: { mark: 'bar' } } }),
      columns,
    ),
  ).toBe('columns.rate.mark only applies to y columns')
})

test('mark and axis take only the values the chart can draw', () => {
  const columns = result(['x', 'y'])
  expect(
    widgetProblem(widget({ x: 'x', y: 'y', columns: { y: { mark: 'area' as unknown as 'bar' } } }), columns),
  ).toBe('columns.y.mark "area" must be bar or line')
  expect(
    widgetProblem(
      widget({ x: 'x', y: 'y', columns: { y: { axis: 'left' as unknown as 'right' } } }),
      columns,
    ),
  ).toBe('columns.y.axis "left" must be right (the left axis is the default)')
})

test('a pivot needs x (rows), series (columns) and one y (cells)', () => {
  const columns = ['driver', 'round', 'points', 'laps']
  const rows = [{ driver: 'VER', round: 1, points: 25, laps: 57 }]
  expect(widgetProblem(widget({ type: 'pivot', series: 'round', y: 'points' }), result(columns, rows))).toBe(
    'Pivots need x (the row labels), series (the column labels) and a single y (the cell values)',
  )
  expect(widgetProblem(widget({ type: 'pivot', x: 'driver', y: 'points' }), result(columns, rows))).toContain(
    'series (the column labels)',
  )
  expect(
    widgetProblem(
      widget({ type: 'pivot', x: 'driver', series: 'round', y: ['points', 'laps'] }),
      result(columns, rows),
    ),
  ).toContain('a single y')
  expect(
    widgetProblem(
      widget({ type: 'pivot', x: 'driver', series: 'round', y: 'points' }),
      result(columns, rows),
    ),
  ).toBeNull()
})

test('a pivot keeps to the series cap on its columns', () => {
  const many = Array.from({ length: 13 }, (_, i) => ({ driver: 'VER', round: i + 1, points: 1 }))
  expect(
    widgetProblem(
      widget({ type: 'pivot', x: 'driver', series: 'round', y: 'points' }),
      result(['driver', 'round', 'points'], many),
    ),
  ).toContain('series "round" has 13 values')
})

test('totals and heat only apply to pivots; chart options do not apply to pivots', () => {
  const pivot = { type: 'pivot' as const, x: 'driver', series: 'round', y: 'points' }
  const columns = result(['driver', 'round', 'points'])
  expect(widgetProblem(widget({ ...pivot, stacked: true }), columns)).toContain('stacked only applies')
  expect(widgetProblem(widget({ ...pivot, curve: 'step' }), columns)).toContain('curve only applies')
  expect(widgetProblem(widget({ ...pivot, orientation: 'horizontal' }), columns)).toContain(
    'orientation only applies',
  )
  expect(widgetProblem(widget({ ...pivot, totals: false, heat: true }), columns)).toBeNull()
  expect(widgetProblem(widget({ x: 'x', y: 'y', totals: false }), result(['x', 'y']))).toBe(
    'totals only applies to tables, pivots and cohorts',
  )
  expect(widgetProblem(widget({ type: 'table', heat: true }), result(['x', 'y']))).toBe(
    'heat only applies to pivots and cohorts',
  )
})

test('limit keeps the top N on bar and pie charts drawn from x and one y', () => {
  const columns = result(['domain', 'stories'])
  expect(widgetProblem(widget({ x: 'domain', y: 'stories', limit: 8 }), columns)).toBeNull()
  expect(widgetProblem(widget({ type: 'pie', x: 'domain', y: 'stories', limit: 5 }), columns)).toBeNull()
  for (const type of ['line', 'area', 'kpi', 'table', 'funnel'] as const) {
    expect(widgetProblem(widget({ type, x: 'domain', y: 'stories', limit: 8 }), columns)).toBe(
      'limit only applies to bar and pie charts',
    )
  }
  const weekly = result(['domain', 'week', 'stories'])
  expect(
    widgetProblem(widget({ type: 'pivot', x: 'domain', series: 'week', y: 'stories', limit: 8 }), weekly),
  ).toBe('limit only applies to bar and pie charts')
  expect(widgetProblem(widget({ x: 'domain', y: 'stories', series: 'week', limit: 8 }), weekly)).toBe(
    'limit does not apply with series (one bar per series value); drop series or limit',
  )
  expect(widgetProblem(widget({ y: 'stories', limit: 8 }), columns)).toBe(
    'limit needs x (the label column) and a single y (the value the rows are ranked by)',
  )
  expect(
    widgetProblem(
      widget({ x: 'domain', y: ['stories', 'points'], limit: 8 }),
      result(['domain', 'stories', 'points']),
    ),
  ).toBe('limit needs x (the label column) and a single y (the value the rows are ranked by)')
  for (const limit of [0, -1, 2.5]) {
    expect(widgetProblem(widget({ x: 'domain', y: 'stories', limit }), columns)).toBe(
      `limit ${limit} must be a positive integer: the number of rows to keep before "Other"`,
    )
  }
})

test('the slice and series caps point at limit, which a pie satisfies', () => {
  const slices = Array.from({ length: 13 }, (_, i) => ({ stage: `s${i}`, n: 1 }))
  const pie = widget({ type: 'pie', x: 'stage', y: 'n' })
  expect(widgetProblem(pie, result(['stage', 'n'], slices))).toBe(
    'Pie has 13 slices; keep it to 12 or fewer (set limit: N to keep the top N and sum the rest into "Other")',
  )
  expect(widgetProblem({ ...pie, limit: 6 }, result(['stage', 'n'], slices))).toBeNull()
  expect(widgetProblem({ ...pie, limit: 12 }, result(['stage', 'n'], slices))).toContain('Pie has 13 slices')
  const many = Array.from({ length: 20 }, (_, i) => ({ x: 1, owner: `o${i}`, a: 1 }))
  expect(widgetProblem(widget({ x: 'x', y: 'a', series: 'owner' }), result(['x', 'owner', 'a'], many))).toBe(
    'series "owner" has 20 values; keep it to 12 or fewer (filter in SQL, or drop series and set limit: N for the top N plus "Other")',
  )
})

test('a funnel needs x (the step) and one y (the count); series does not apply', () => {
  const columns = ['stage', 'deals', 'amount', 'owner']
  const rows = [{ stage: 'qualified', deals: 40, amount: 1, owner: 'Ada' }]
  expect(widgetProblem(widget({ type: 'funnel', y: 'deals' }), result(columns, rows))).toBe(
    'Funnels need x (the step) and a single y (the count per step), one row per step in order',
  )
  expect(widgetProblem(widget({ type: 'funnel', x: 'stage' }), result(columns, rows))).toContain('a single y')
  expect(
    widgetProblem(widget({ type: 'funnel', x: 'stage', y: ['deals', 'amount'] }), result(columns, rows)),
  ).toContain('a single y')
  expect(
    widgetProblem(widget({ type: 'funnel', x: 'stage', y: 'deals', series: 'owner' }), result(columns, rows)),
  ).toBe('series does not apply to funnels (one bar per step); drop series or split the steps in SQL')
  expect(widgetProblem(widget({ type: 'funnel', x: 'stage', y: 'deals' }), result(columns, rows))).toBeNull()
})

test('a funnel accepts a step larger than the one before; the chart options do not apply to it', () => {
  const funnel = { type: 'funnel' as const, x: 'stage', y: 'deals' }
  const growing = result(
    ['stage', 'deals'],
    [
      { stage: 'a', deals: 10 },
      { stage: 'b', deals: 25 },
    ],
  )
  expect(widgetProblem(widget(funnel), growing)).toBeNull()
  expect(widgetProblem(widget({ ...funnel, stacked: true }), growing)).toBe(
    'stacked only applies to bar and area charts',
  )
  expect(widgetProblem(widget({ ...funnel, orientation: 'horizontal' }), growing)).toBe(
    'orientation only applies to bar charts',
  )
  expect(widgetProblem(widget({ ...funnel, curve: 'step' }), growing)).toBe(
    'curve only applies to line and area charts',
  )
})

test('a waterfall needs x (the steps) and one signed y, and takes no series', () => {
  const columns = ['step', 'change', 'count', 'kind']
  const rows = [{ step: 'New', change: 120, count: 3, kind: 'in' }]
  expect(widgetProblem(widget({ type: 'waterfall', y: 'change' }), result(columns, rows))).toBe(
    'Waterfalls need x (the step labels) and a single y (the signed change of each step)',
  )
  expect(widgetProblem(widget({ type: 'waterfall', x: 'step' }), result(columns, rows))).toContain(
    'a single y',
  )
  expect(
    widgetProblem(widget({ type: 'waterfall', x: 'step', y: ['change', 'count'] }), result(columns, rows)),
  ).toContain('a single y')
  expect(
    widgetProblem(
      widget({ type: 'waterfall', x: 'step', y: 'change', series: 'kind' }),
      result(columns, rows),
    ),
  ).toBe('series does not apply to waterfalls (one bar per row); drop series')
  expect(
    widgetProblem(widget({ type: 'waterfall', x: 'step', y: 'change' }), result(columns, rows)),
  ).toBeNull()
})

test('total only applies to waterfalls; chart options do not apply to waterfalls', () => {
  const waterfall = { type: 'waterfall' as const, x: 'step', y: 'change' }
  const columns = result(['step', 'change'])
  expect(widgetProblem(widget({ ...waterfall, stacked: true }), columns)).toContain('stacked only applies')
  expect(widgetProblem(widget({ ...waterfall, curve: 'step' }), columns)).toContain('curve only applies')
  expect(widgetProblem(widget({ ...waterfall, orientation: 'horizontal' }), columns)).toContain(
    'orientation only applies',
  )
  expect(widgetProblem(widget({ ...waterfall, total: false }), columns)).toBeNull()
  expect(widgetProblem(widget({ x: 'x', y: 'y', total: false }), result(['x', 'y']))).toBe(
    'total only applies to waterfalls',
  )
})

test('a KPI over several rows needs value in every row, since each row is a sparkline point', () => {
  const kpi = widget({ type: 'kpi' })
  const months = (values: (number | null)[]) =>
    result(
      ['month', 'value'],
      values.map((value, i) => ({ month: `2026-0${i + 1}`, value })),
    )
  expect(widgetProblem(kpi, months([10, 12, 11]))).toBeNull()
  expect(widgetProblem(kpi, months([10, null, 11]))).toBe(
    'A KPI with several rows needs a number in "value" on every row (row 2 has none); coalesce it or drop the row',
  )
  expect(widgetProblem(kpi, months([null]))).toBeNull()
})

const numeric = (columns: string[], numbers: string[]): QueryResult => ({
  columns: columns.map((name) => ({
    name,
    type: numbers.includes(name) ? 'BIGINT' : 'VARCHAR',
    kind: numbers.includes(name) ? 'number' : 'string',
  })),
  rows: [],
})

test('a table column takes a heat scale or an inline bar when it is numeric', () => {
  const stories = numeric(['title', 'points', 'num_comments'], ['points', 'num_comments'])
  const table = { type: 'table' as const }
  expect(
    widgetProblem(
      widget({ ...table, columns: { points: { style: 'bar' }, num_comments: { style: 'heat' } } }),
      stories,
    ),
  ).toBeNull()
  expect(widgetProblem(widget({ ...table, columns: { title: { style: 'heat' } } }), stories)).toBe(
    'columns.title.style needs a numeric column; "title" is a string',
  )
  expect(widgetProblem(widget({ ...table, columns: { score: { style: 'bar' } } }), stories)).toBe(
    'columns.score.style names a column that is not in the result (got: title, points, num_comments)',
  )
  expect(
    widgetProblem(
      widget({ ...table, columns: { points: { style: 'gradient' as unknown as 'heat' } } }),
      stories,
    ),
  ).toBe('columns.points.style "gradient" must be heat, bar or sparkline')
})

test('style is refused on other widget types, naming the field', () => {
  const stories = numeric(['title', 'points'], ['points'])
  for (const type of ['kpi', 'bar', 'line', 'area', 'pie', 'pivot'] as const) {
    expect(widgetProblem(widget({ type, columns: { points: { style: 'heat' } } }), stories)).toBe(
      'columns.points.style only applies to tables',
    )
  }
})

test('totals apply to tables as well as pivots', () => {
  expect(
    widgetProblem(widget({ type: 'table', totals: true }), numeric(['title', 'points'], ['points'])),
  ).toBeNull()
  expect(widgetProblem(widget({ type: 'kpi', totals: true }), numeric(['value'], ['value']))).toBe(
    'totals only applies to tables, pivots and cohorts',
  )
})

test('decimals, compact and unit say how a number prints, on the widget or on one column', () => {
  const sales = result(['month', 'deals'])
  expect(
    widgetProblem(widget({ x: 'month', y: 'deals', decimals: 1, compact: true, unit: 'deals' }), sales),
  ).toBeNull()
  expect(
    widgetProblem(
      widget({ x: 'month', y: 'deals', columns: { deals: { decimals: 0, unit: 'deals' } } }),
      sales,
    ),
  ).toBeNull()
})

test('decimals are a whole number from 0 to 4, and a unit is a short word, naming the field', () => {
  const sales = result(['month', 'deals'])
  expect(widgetProblem(widget({ x: 'month', y: 'deals', decimals: 6 }), sales)).toBe(
    'decimals 6 must be a whole number from 0 to 4',
  )
  expect(
    widgetProblem(widget({ x: 'month', y: 'deals', columns: { deals: { decimals: 1.5 } } }), sales),
  ).toBe('columns.deals.decimals 1.5 must be a whole number from 0 to 4')
  expect(widgetProblem(widget({ x: 'month', y: 'deals', unit: ' ' }), sales)).toBe(
    'unit must be a short word such as "deals" (1 to 16 characters)',
  )
  expect(widgetProblem(widget({ x: 'month', y: 'deals', unit: 'closed-won deals this month' }), sales)).toBe(
    'unit must be a short word such as "deals" (1 to 16 characters)',
  )
})

test('a unit only goes with plain numbers, on the widget or on a column in its own format', () => {
  const sales = result(['month', 'deals'])
  expect(widgetProblem(widget({ x: 'month', y: 'deals', format: 'currency', unit: 'deals' }), sales)).toBe(
    'unit only goes with plain numbers; a currency already says what it counts',
  )
  expect(
    widgetProblem(
      widget({ x: 'month', y: 'deals', columns: { deals: { format: 'percent', unit: 'deals' } } }),
      sales,
    ),
  ).toBe('columns.deals.unit only goes with plain numbers; a percent already says what it counts')
  const priced = numeric(['month', 'deals', 'revenue'], ['deals', 'revenue'])
  const inherited =
    'unit "deals" would follow revenue\'s currency values; a unit only goes with plain numbers, so set it on the ' +
    'columns it counts (columns.<c>.unit)'
  expect(
    widgetProblem(
      widget({
        x: 'month',
        y: ['deals', 'revenue'],
        unit: 'deals',
        columns: { revenue: { format: 'currency' } },
      }),
      priced,
    ),
  ).toBe(inherited)
  expect(
    widgetProblem(
      widget({ type: 'kpi', unit: 'deals', columns: { value: { format: 'percent' } } }),
      numeric(['value'], ['value']),
    ),
  ).toBe(
    'unit "deals" would follow value\'s percent values; a unit only goes with plain numbers, so set it on the columns it counts (columns.<c>.unit)',
  )
  expect(
    widgetProblem(
      widget({ type: 'table', format: 'currency', y: 'amount', columns: { days_idle: { unit: 'days' } } }),
      numeric(['deal', 'owner', 'amount', 'days_idle'], ['amount', 'days_idle']),
    ),
  ).toBeNull()
  expect(
    widgetProblem(
      widget({
        x: 'month',
        y: 'deals',
        format: 'currency',
        columns: { deals: { format: 'number', unit: 'deals' } },
      }),
      sales,
    ),
  ).toBeNull()
})

test('a goal is a positive number on a KPI', () => {
  const won = { ...numeric(['value'], ['value']), rows: [{ value: 6_900_000 }] }
  expect(widgetProblem(widget({ type: 'kpi', goal: 10_000_000 }), won)).toBeNull()
  expect(widgetProblem(widget({ type: 'kpi', goal: 0 }), won)).toBe(
    'goal 0 must be a positive number: the value the KPI works towards',
  )
  expect(widgetProblem(widget({ x: 'month', y: 'deals', goal: 5 }), result(['month', 'deals']))).toBe(
    'goal only applies to KPIs; on a chart, draw a target with referenceLines',
  )
})

test('a goal column on a KPI holds a number in every row', () => {
  const won = {
    ...numeric(['value', 'goal'], ['value', 'goal']),
    rows: [{ value: 6_900_000, goal: 10_000_000 }],
  }
  expect(widgetProblem(widget({ type: 'kpi' }), won)).toBeNull()
  const typo = result(['value', 'goal'], [{ value: 6_900_000, goal: 'ten million' }])
  expect(widgetProblem(widget({ type: 'kpi' }), typo)).toBe(
    'The "goal" column must be a number in every row (row 1 has "ten million"); cast it or drop the column',
  )
})
