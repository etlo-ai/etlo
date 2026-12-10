import {
  isMetricWidget,
  MAX_DECIMALS,
  MAX_UNIT,
  WIDGET_PALETTES,
  type ColumnConfig,
  type Grain,
  type NumberStyle,
  type QueryResult,
  type ValueFormat,
  type WidgetDef,
  type WidgetType,
} from '../shared/types.ts'
import { rulesProblem, styleProblem, tableProblem, totalProblem } from './widget-table-validation.ts'

export function completePeriodsProblem(widget: WidgetDef, grain: Grain | null): string | null {
  if (!widget.completePeriodsOnly || grain !== null) return null
  if (isMetricWidget(widget)) {
    return 'completePeriodsOnly needs a time grain so the engine knows which bucket is still open; set grain (e.g. "day", "week", "month"), bind a grain filter, or remove completePeriodsOnly'
  }
  return 'completePeriodsOnly needs {{grain: column}} in the SQL, so the engine knows which bucket is still open'
}

const MAX_SERIES = 12
const MAX_COHORT_PERIODS = 24
const COLOR = /^(chart-[1-5]|#[0-9a-fA-F]{3,8}|[a-zA-Z]+|(rgb|rgba|hsl|hsla|oklch|oklab)\([0-9\s.,%/-]+\))$/

export function colorProblem(where: string, color: string): string | null {
  if (COLOR.test(color)) return null
  return `${where} "${color}" must be chart-1 … chart-5 or a CSS color`
}
const MARKS = new Set(['bar', 'line'])

function comboFieldProblem(
  widget: WidgetDef,
  ys: string[],
  name: string,
  field: 'mark' | 'axis',
): string | null {
  if (!MARKS.has(widget.type)) return `columns.${name}.${field} only applies to bar and line charts`
  if (widget.series) {
    if (isMetricWidget(widget)) {
      return `columns.${name}.${field} only applies to multi-metric bar and line charts without a series split; remove ${field} or use metrics`
    }
    return `columns.${name}.${field} does not apply with series (one y per series); drop series or ${field}`
  }
  if (!ys.includes(name)) return `columns.${name}.${field} only applies to y columns`
  return null
}

function comboProblem(widget: WidgetDef, ys: string[], name: string, config: ColumnConfig): string | null {
  for (const field of ['mark', 'axis'] as const) {
    if (config[field] === undefined) continue
    const problem = comboFieldProblem(widget, ys, name, field)
    if (problem) return problem
  }
  if (config.mark !== undefined && !MARKS.has(config.mark)) {
    return `columns.${name}.mark "${config.mark}" must be bar or line`
  }
  if (config.axis !== undefined && config.axis !== 'right') {
    return `columns.${name}.axis "${config.axis}" must be right (the left axis is the default)`
  }
  return null
}

function numberStyleProblem(where: string, style: NumberStyle): string | null {
  const { decimals, unit } = style
  if (decimals !== undefined && (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_DECIMALS)) {
    return `${where}decimals ${decimals} must be a whole number from 0 to ${MAX_DECIMALS}`
  }
  if (unit !== undefined && (unit.trim() === '' || unit.length > MAX_UNIT)) {
    return `${where}unit must be a short word such as "deals" (1 to ${MAX_UNIT} characters)`
  }
  return null
}

const counts = (format: ValueFormat | undefined) => format === 'currency' || format === 'percent'

const ONLY_Y_PRINTS_AS_THE_WIDGET: readonly WidgetType[] = ['table', 'scatter', 'cohort']

function columnUnitProblem(
  widget: WidgetDef,
  ys: readonly string[],
  name: string,
  config: ColumnConfig,
): string | null {
  const inherits = !ONLY_Y_PRINTS_AS_THE_WIDGET.includes(widget.type) || ys.includes(name)
  const unit = config.unit ?? (inherits ? widget.unit : undefined)
  const format = config.format ?? (inherits ? widget.format : undefined)
  if (unit === undefined || !counts(format)) return null
  if (config.unit !== undefined) {
    return `columns.${name}.unit only goes with plain numbers; a ${format} already says what it counts`
  }
  return `unit "${unit}" would follow ${name}'s ${format} values; a unit only goes with plain numbers, so set it on the columns it counts (columns.<c>.unit)`
}

function unitProblem(widget: WidgetDef, ys: readonly string[]): string | null {
  if (widget.unit !== undefined && counts(widget.format)) {
    return `unit only goes with plain numbers; a ${widget.format} already says what it counts`
  }
  for (const [name, config] of Object.entries(widget.columns ?? {})) {
    const problem = columnUnitProblem(widget, ys, name, config)
    if (problem) return problem
  }
  return null
}

function goalColumnProblem(result: QueryResult): string | null {
  if (!result.columns.some((c) => c.name === 'goal')) return null
  const row = result.rows.findIndex(
    (r) => r.goal !== null && r.goal !== undefined && typeof r.goal !== 'number',
  )
  const bad = result.rows[row]
  if (!bad) return null
  const value = JSON.stringify(bad.goal)
  return `The "goal" column must be a number in every row (row ${row + 1} has ${value}); cast it or drop the column`
}

function goalProblem(widget: WidgetDef, result: QueryResult): string | null {
  if (widget.goal !== undefined) {
    if (widget.type !== 'kpi') {
      return 'goal only applies to KPIs; on a chart, draw a target with referenceLines'
    }
    if (!Number.isFinite(widget.goal) || widget.goal <= 0) {
      return `goal ${widget.goal} must be a positive number: the value the KPI works towards`
    }
  }
  return widget.type === 'kpi' ? goalColumnProblem(result) : null
}

function yColumns(widget: WidgetDef): string[] {
  if (widget.y === undefined) return []
  return Array.isArray(widget.y) ? widget.y : [widget.y]
}

function dashedProblem(widget: WidgetDef, name: string, config: ColumnConfig): string | null {
  if (config.dashed === undefined) return null
  if (widget.type === 'area') return null
  if (widget.type === 'line' && config.mark !== 'bar') return null
  if (widget.type === 'bar' && config.mark === 'line') return null
  return `columns.${name}.dashed only applies to line and area marks; remove dashed or set mark: "line"`
}

function columnConfigProblem(
  widget: WidgetDef,
  ys: string[],
  name: string,
  config: ColumnConfig,
  result: QueryResult,
): string | null {
  if (config.color) {
    const problem = colorProblem(`columns.${name}.color`, config.color)
    if (problem) return problem
  }
  return (
    numberStyleProblem(`columns.${name}.`, config) ??
    comboProblem(widget, ys, name, config) ??
    dashedProblem(widget, name, config) ??
    styleProblem(widget, name, config, result) ??
    totalProblem(widget, name, config, result) ??
    rulesProblem(widget, name, config, result)
  )
}

function columnsProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  for (const [name, config] of Object.entries(widget.columns ?? {})) {
    const problem = columnConfigProblem(widget, ys, name, config, result)
    if (problem) return problem
  }
  return null
}

function missingColumnProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  const names = result.columns.map((c) => c.name)
  const got = `got: ${names.join(', ')}`
  for (const column of [widget.x, widget.series, widget.size, widget.label, ...ys]) {
    if (column && !names.includes(column)) return `Column "${column}" is not in the result (${got})`
  }
  return null
}

function sizeLabelProblem(widget: WidgetDef, result: QueryResult): string | null {
  if (widget.size !== undefined) {
    if (widget.type !== 'scatter' && widget.type !== 'cohort') {
      return 'size only applies to scatter charts and cohorts'
    }
    const column = result.columns.find((c) => c.name === widget.size)
    if (column && column.kind !== 'number') {
      return `size needs a numeric column; "${widget.size}" is a ${column.kind}`
    }
  }
  if (widget.label !== undefined && widget.type !== 'scatter') {
    return 'label only applies to scatter charts'
  }
  return null
}

const CHART_OPTION_RULES: readonly [(widget: WidgetDef) => boolean, readonly WidgetType[], string][] = [
  [(w) => Boolean(w.stacked), ['bar', 'area'], 'stacked only applies to bar and area charts'],
  [(w) => Boolean(w.orientation), ['bar'], 'orientation only applies to bar charts'],
  [(w) => Boolean(w.curve), ['line', 'area'], 'curve only applies to line and area charts'],
  [
    (w) => w.legend !== undefined,
    ['bar', 'line', 'area', 'pie', 'scatter'],
    'legend only applies to bar, line, area, pie and scatter charts',
  ],
  [(w) => w.missing !== undefined, ['line', 'area'], 'missing only applies to line and area charts'],
  [(w) => w.donut !== undefined, ['pie'], 'donut only applies to pie charts'],
  [
    (w) => w.xAxis !== undefined,
    ['bar', 'line', 'area', 'scatter', 'waterfall'],
    'xAxis only applies to bar, line, area, scatter and waterfall charts',
  ],
  [
    (w) => w.totals !== undefined,
    ['table', 'pivot', 'cohort'],
    'totals only applies to tables, pivots and cohorts',
  ],
  [(w) => w.heat !== undefined, ['pivot', 'cohort'], 'heat only applies to pivots and cohorts'],
  [(w) => w.total !== undefined, ['waterfall'], 'total only applies to waterfalls'],
]

function eventMarkerProblem(index: number, x: string | number): string | null {
  if (typeof x === 'string') {
    return x.trim() === '' ? `referenceLines[${index}].x must be a non-empty label or finite number` : null
  }
  return Number.isFinite(x) ? null : `referenceLines[${index}].x must be a finite number`
}

function valueReferenceProblem(index: number, line: { value?: number; to?: number }): string | null {
  if (line.value === undefined) {
    return `referenceLines[${index}] needs either x (vertical marker) or value (horizontal line or band)`
  }
  if (!Number.isFinite(line.value)) {
    return `referenceLines[${index}].value must be a finite number`
  }
  if (line.to !== undefined && (!Number.isFinite(line.to) || line.to <= line.value)) {
    return `referenceLines[${index}].to must be a finite number above value (${line.value})`
  }
  return null
}

function referenceLinesProblem(widget: WidgetDef): string | null {
  for (const [index, line] of (widget.referenceLines ?? []).entries()) {
    const raw: { x?: string | number; value?: number; to?: number } = line
    if (raw.x !== undefined) {
      if (raw.value !== undefined || raw.to !== undefined) {
        return `referenceLines[${index}] cannot combine x with value or to; set either x or value`
      }
      const problem = eventMarkerProblem(index, raw.x)
      if (problem) return problem
      continue
    }
    const problem = valueReferenceProblem(index, raw)
    if (problem) return problem
  }
  return null
}

function chartOptionProblem(widget: WidgetDef): string | null {
  for (const [isSet, allowed, message] of CHART_OPTION_RULES) {
    if (isSet(widget) && !allowed.includes(widget.type)) return message
  }
  return null
}

function axisBoundsProblem(widget: WidgetDef): string | null {
  const { min, max } = widget.yAxis ?? {}
  if (min !== undefined && max !== undefined && min >= max) {
    return `yAxis min ${min} must be below max ${max}, or leave one of them out`
  }
  return null
}

function paletteProblem(widget: WidgetDef): string | null {
  if (widget.palette !== undefined && !(WIDGET_PALETTES as readonly string[]).includes(widget.palette)) {
    return `palette "${widget.palette}" is not one of: ${WIDGET_PALETTES.join(', ')}`
  }
  return null
}

export function widgetProblem(widget: WidgetDef, result: QueryResult): string | null {
  const ys = yColumns(widget)
  const checks = [
    () => missingColumnProblem(widget, ys, result),
    () => numberStyleProblem('', widget),
    () => unitProblem(widget, ys),
    () => paletteProblem(widget),
    () => columnsProblem(widget, ys, result),
    () => goalProblem(widget, result),
    () => tableProblem(widget, result),
    () => sizeLabelProblem(widget, result),
    () => chartOptionProblem(widget),
    () => limitProblem(widget, ys),
    () => axisBoundsProblem(widget),
    () => referenceLinesProblem(widget),
    () => typeProblem(widget, result),
  ]
  for (const check of checks) {
    const problem = check()
    if (problem) return problem
  }
  return null
}

function pieProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  if (!widget.x || ys.length !== 1) return 'Pie charts need x (slice label) and a single y (slice value)'
  if (widget.series) {
    if (isMetricWidget(widget)) {
      return 'series does not apply to pies (one slice per row); remove series and use breakdown instead'
    }
    return 'series does not apply to pies (one slice per row); drop series or split the slices in SQL'
  }
  const slices = drawnRows(widget, result.rows.length)
  if (slices > MAX_SERIES) {
    return `Pie has ${slices} slices; keep it to ${MAX_SERIES} or fewer (set limit: N to keep the top N and sum the rest into "Other")`
  }
  return null
}

function funnelProblem(widget: WidgetDef, ys: string[]): string | null {
  if (!widget.x || ys.length !== 1) {
    return 'Funnels need x (the step) and a single y (the count per step), one row per step in order'
  }
  if (widget.series) {
    return 'series does not apply to funnels (one bar per step); drop series or split the steps in SQL'
  }
  return null
}

function waterfallProblem(widget: WidgetDef, ys: string[]): string | null {
  if (!widget.x || ys.length !== 1) {
    return 'Waterfalls need x (the step labels) and a single y (the signed change of each step)'
  }
  if (widget.series) return 'series does not apply to waterfalls (one bar per row); drop series'
  return null
}

function scatterProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  const [y] = ys
  if (!widget.x || ys.length !== 1 || y === undefined) {
    return 'Scatter charts need x (horizontal value) and a single y (vertical value)'
  }
  const numeric =
    numericRoleProblem('Scatter charts', 'x', widget.x, result) ??
    numericRoleProblem('Scatter charts', 'y', y, result)
  if (numeric) return numeric
  return widget.series ? seriesCapProblem(widget, widget.series, result) : null
}

function cohortProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  const { x, series } = widget
  const [y] = ys
  if (!x || !series || ys.length !== 1 || y === undefined) {
    return 'Cohorts need x (the cohort row), series (the period offset) and a single y (the cell value)'
  }
  const missing = [x, series].find((name) => !result.columns.some((c) => c.name === name))
  if (missing) return `Column "${missing}" is not in the result`
  const numeric = numericRoleProblem('Cohorts', 'y', y, result)
  if (numeric) return numeric
  const count = new Set(result.rows.map((row) => String(row[series]))).size
  if (count > MAX_COHORT_PERIODS) {
    return `series "${series}" has ${count} periods; keep it to ${MAX_COHORT_PERIODS} or fewer (filter the period offset in SQL)`
  }
  return null
}

function numericRoleProblem(
  chart: string,
  role: 'x' | 'y',
  name: string,
  result: QueryResult,
): string | null {
  const column = result.columns.find((c) => c.name === name)
  if (!column) return `Column "${name}" is not in the result`
  if (column.kind === 'number') return null
  return `${chart} need a numeric ${role} column; "${name}" is a ${column.kind}`
}

function cartesianSeriesProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  if (!widget.series) return null
  if (ys.length !== 1) return 'With series, set exactly one y column'
  return seriesCapProblem(widget, widget.series, result)
}

function pivotProblem(widget: WidgetDef, ys: string[], result: QueryResult): string | null {
  if (!widget.x || !widget.series || ys.length !== 1) {
    return 'Pivots need x (the row labels), series (the column labels) and a single y (the cell values)'
  }
  return seriesCapProblem(widget, widget.series, result)
}

function kpiProblem(widget: WidgetDef, result: QueryResult): string | null {
  const names = result.columns.map((c) => c.name)
  if (!names.includes('value')) {
    return `KPI queries must return a column named "value" (got: ${names.join(', ')})`
  }
  return sparklineProblem(widget, result)
}

function typeProblem(widget: WidgetDef, result: QueryResult): string | null {
  const ys = yColumns(widget)
  switch (widget.type) {
    case 'kpi':
      return kpiProblem(widget, result)
    case 'pie':
      return pieProblem(widget, ys, result)
    case 'pivot':
      return pivotProblem(widget, ys, result)
    case 'funnel':
      return funnelProblem(widget, ys)
    case 'waterfall':
      return waterfallProblem(widget, ys)
    case 'scatter':
      return scatterProblem(widget, ys, result)
    case 'cohort':
      return cohortProblem(widget, ys, result)
    case 'bar':
    case 'line':
    case 'area':
      return cartesianSeriesProblem(widget, ys, result)
    case 'table':
      return null
  }
}

const WIDGET_TYPES: WidgetType[] = [
  'kpi',
  'bar',
  'line',
  'area',
  'pie',
  'table',
  'pivot',
  'funnel',
  'waterfall',
  'scatter',
  'cohort',
]

export function drawableTypes(
  widget: WidgetDef,
  result: QueryResult,
  breakdown: string | null = null,
): WidgetType[] {
  const family = WIDGET_TYPES.filter((type) => (type === 'kpi') === (widget.type === 'kpi'))
  const effective =
    widget.breakdowns !== undefined && breakdown === null ? { ...widget, series: undefined } : widget
  return family.filter((type) => typeProblem({ ...effective, type }, result) === null)
}

function seriesCapProblem(widget: WidgetDef, series: string, result: QueryResult) {
  const count = new Set(result.rows.map((row) => String(row[series]))).size
  if (count > MAX_SERIES) {
    if (isMetricWidget(widget)) {
      return `breakdown has ${count} values; keep it to ${MAX_SERIES} or fewer (pick a lower-cardinality dimension, add a dashboard filter, or use grain: null with limit: N for the top N plus "Other")`
    }
    return `series "${series}" has ${count} values; keep it to ${MAX_SERIES} or fewer (filter in SQL, or drop series and set limit: N for the top N plus "Other")`
  }
  return null
}

const LIMIT_TYPES = new Set(['bar', 'pie'])

function limitProblem(widget: WidgetDef, ys: string[]): string | null {
  if (widget.limit === undefined) return null
  if (!LIMIT_TYPES.has(widget.type)) return 'limit only applies to bar and pie charts'
  if (widget.series) {
    if (isMetricWidget(widget)) {
      return 'limit only applies to categorical bar and pie widgets without a series split; set grain: null with breakdown, or remove limit'
    }
    return 'limit does not apply with series (one bar per series value); drop series or limit'
  }
  if (!widget.x || ys.length !== 1) {
    if (isMetricWidget(widget)) {
      return 'limit only applies to single-metric bar and pie widgets; use metric instead of metrics, or remove limit'
    }
    return 'limit needs x (the label column) and a single y (the value the rows are ranked by)'
  }
  if (!Number.isInteger(widget.limit) || widget.limit < 1) {
    return `limit ${widget.limit} must be a positive integer: the number of rows to keep before "Other"`
  }
  return null
}

function drawnRows(widget: WidgetDef, rows: number) {
  if (widget.limit === undefined || rows <= widget.limit) return rows
  return widget.limit + 1
}

function sparklineProblem(widget: WidgetDef, result: QueryResult) {
  if (result.rows.length < 2) return null
  const empty = result.rows.findIndex((row) => typeof row.value !== 'number')
  if (empty === -1) return null
  if (isMetricWidget(widget)) {
    return `A KPI with several rows needs a number in "value" on every row (row ${empty + 1} has none); remove grain for a single KPI number or handle empty buckets in the metric SQL`
  }
  return `A KPI with several rows needs a number in "value" on every row (row ${empty + 1} has none); coalesce it or drop the row`
}
