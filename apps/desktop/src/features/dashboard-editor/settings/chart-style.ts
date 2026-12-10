import { asArray, type Result } from '~/features/dashboard/widgets/chart-series'
import type { WidgetData, WidgetDef, WidgetType } from '~/lib/engine'

type ColumnConfig = NonNullable<WidgetDef['columns']>[string]

const REFUSED_ELSEWHERE = {
  stacked: ['bar', 'area'],
  orientation: ['bar'],
  curve: ['line', 'area'],
  legend: ['bar', 'line', 'area', 'pie', 'scatter'],
  missing: ['line', 'area'],
  donut: ['pie'],
  xAxis: ['bar', 'line', 'area', 'scatter', 'waterfall'],
  totals: ['table', 'pivot', 'cohort'],
  heat: ['pivot', 'cohort'],
  limit: ['bar', 'pie'],
  total: ['waterfall'],
  goal: ['kpi'],
  lowerIsBetter: ['kpi'],
  visible: ['table'],
  sort: ['table'],
  pageSize: ['table'],
  size: ['scatter', 'cohort'],
  label: ['scatter'],
} satisfies Partial<Record<keyof WidgetDef, WidgetType[]>>

const DRAWN_ON = {
  labels: ['bar', 'line', 'area', 'pie', 'scatter'],
  referenceLines: ['bar', 'line', 'area', 'scatter', 'waterfall'],
  yAxis: ['bar', 'line', 'area', 'scatter', 'waterfall'],
} satisfies Partial<Record<keyof WidgetDef, WidgetType[]>>

const TAKEN_BY: Record<StyleOption, readonly WidgetType[]> = { ...REFUSED_ELSEWHERE, ...DRAWN_ON }

export type StyleOption = keyof typeof REFUSED_ELSEWHERE | keyof typeof DRAWN_ON

export function takes(type: WidgetType, option: StyleOption) {
  return TAKEN_BY[option].includes(type)
}

const COLUMN_OPTIONS = {
  mark: ['bar', 'line'],
  axis: ['bar', 'line'],
  dashed: ['line', 'area', 'bar'],
  style: ['table'],
  total: ['table'],
  rules: ['table'],
} satisfies Partial<Record<keyof ColumnConfig, WidgetType[]>>

export function retype(widget: WidgetDef, type: WidgetType): Partial<WidgetDef> {
  const patch: Partial<WidgetDef> = { type }
  for (const [option, types] of Object.entries(REFUSED_ELSEWHERE)) {
    const key = option as keyof typeof REFUSED_ELSEWHERE
    if (widget[key] !== undefined && !(types as WidgetType[]).includes(type)) patch[key] = undefined
  }
  const columns = retypedColumns(widget.columns, type)
  if (columns !== widget.columns) patch.columns = columns
  return patch
}

function stripColumnConfig(config: ColumnConfig, type: WidgetType): { left: ColumnConfig; changed: boolean } {
  let changed = false
  const left = { ...config }
  for (const [option, types] of Object.entries(COLUMN_OPTIONS)) {
    const key = option as keyof typeof COLUMN_OPTIONS
    if (left[key] === undefined || (types as WidgetType[]).includes(type)) continue
    delete left[key]
    changed = true
  }
  if (type === 'bar' && left.dashed !== undefined && left.mark !== 'line') {
    delete left.dashed
    changed = true
  }
  return { left, changed }
}

function retypedColumns(columns: WidgetDef['columns'], type: WidgetType) {
  if (!columns) return columns
  let changed = false
  const kept: Record<string, ColumnConfig> = {}
  for (const [name, config] of Object.entries(columns)) {
    const stripped = stripColumnConfig(config, type)
    if (stripped.changed) changed = true
    if (Object.keys(stripped.left).length > 0) kept[name] = stripped.left
  }
  if (!changed) return columns
  return Object.keys(kept).length > 0 ? kept : undefined
}

export function offeredTypes(widget: WidgetDef, data: WidgetData | undefined): WidgetType[] {
  const types = data?.types ?? []
  return types.includes(widget.type) ? types : [...types, widget.type]
}

export function drawsSeveralSeries(widget: WidgetDef, columns: Result['columns']) {
  if (widget.series) return true
  const named = asArray(widget.y)
  if (named.length > 0) return named.length > 1
  const x = widget.x ?? columns[0]?.name
  return columns.filter((column) => column.name !== x).length > 1
}
