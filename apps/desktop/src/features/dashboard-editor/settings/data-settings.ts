import { asArray, type Result } from '~/features/dashboard/widgets/chart-series'
import { KIND_LABEL, type ColumnChoice } from '~/features/dashboard-editor/settings/column-picker'
import type { ColumnKind, WidgetDef, WidgetType } from '~/lib/engine'

export type ColumnRole = 'x' | 'y' | 'series' | 'size' | 'label'

export interface DataRole {
  role: ColumnRole
  label: string
  multiple: boolean
  usedAs: string
  numeric: boolean
  optional: boolean
}

type RoleTraits = Partial<Pick<DataRole, 'usedAs' | 'multiple' | 'numeric' | 'optional'>>

const role = (name: ColumnRole, label: string, traits: RoleTraits = {}): DataRole => ({
  role: name,
  label,
  usedAs: label,
  multiple: false,
  numeric: name === 'y',
  optional: false,
  ...traits,
})

const SPLIT = role('series', 'Split by', { optional: true })
const CHART_ROLES = [
  role('x', 'X axis', { usedAs: 'the X axis' }),
  role('y', 'Values', { multiple: true }),
  SPLIT,
]
const ONE_VALUE = (x: string) => [role('x', x, { usedAs: `the ${x.toLowerCase()}` }), role('y', 'Value')]

const ROLES: Record<WidgetType, DataRole[]> = {
  bar: CHART_ROLES,
  line: CHART_ROLES,
  area: CHART_ROLES,
  pie: ONE_VALUE('Slices'),
  funnel: ONE_VALUE('Steps'),
  waterfall: ONE_VALUE('Steps'),
  pivot: [
    role('x', 'Rows', { usedAs: 'the rows' }),
    role('series', 'Columns', { usedAs: 'the columns' }),
    role('y', 'Cells', { usedAs: 'the cells' }),
  ],
  kpi: [],
  table: [],
  scatter: [
    role('x', 'X axis', { usedAs: 'the X axis', numeric: true }),
    role('y', 'Y axis', { usedAs: 'the Y axis' }),
    SPLIT,
    role('size', 'Bubble size', { usedAs: 'the bubble size', numeric: true, optional: true }),
    role('label', 'Point label', { usedAs: 'the point label', optional: true }),
  ],
  cohort: [
    role('x', 'Cohort', { usedAs: 'the cohort' }),
    role('series', 'Period', { usedAs: 'the period' }),
    role('y', 'Value', { usedAs: 'the value' }),
    role('size', 'Cohort size', { usedAs: 'the cohort size', numeric: true, optional: true }),
  ],
}

export function dataRoles(type: WidgetType): DataRole[] {
  return ROLES[type]
}

export function drawnWidget(widget: WidgetDef, result: Result): WidgetDef {
  const first = result.columns[0]
  if (!dataRoles(widget.type).some((candidate) => candidate.role === 'x') || !first) return widget
  const x = widget.x ?? first.name
  const named = asArray(widget.y)
  const y = named.length > 0 ? widget.y : result.columns.filter((c) => c.name !== x).map((c) => c.name)
  return { ...widget, x, y }
}

export function rolePatch(
  widget: WidgetDef,
  name: ColumnRole,
  value: string | string[] | undefined,
): Partial<WidgetDef> {
  const patch: Partial<WidgetDef> = { [name]: value }
  const next = { ...widget, ...patch }
  const columns = withoutStaleCombo(widget.columns, next.series ? [] : asArray(next.y))
  return columns === widget.columns ? patch : { ...patch, columns }
}

function withoutStaleCombo(columns: WidgetDef['columns'], values: string[]): WidgetDef['columns'] {
  const stale = Object.entries(columns ?? {}).filter(
    ([name, config]) => !values.includes(name) && (config.mark !== undefined || config.axis !== undefined),
  )
  if (stale.length === 0) return columns
  const kept = { ...columns }
  for (const [name, { mark: _mark, axis: _axis, ...rest }] of stale) {
    if (Object.keys(rest).length > 0) kept[name] = rest
    else delete kept[name]
  }
  return Object.keys(kept).length > 0 ? kept : undefined
}

const MAX_SERIES = 12
const MAX_COHORT_PERIODS = 24

export function columnChoices(widget: WidgetDef, result: Result, name: ColumnRole): ColumnChoice[] {
  const roles = dataRoles(widget.type)
  const own = roles.find((candidate) => candidate.role === name)
  return result.columns.map((column) => ({
    name: column.name,
    kind: column.kind,
    problem: own ? choiceProblem(widget, result, roles, own, column.name, column.kind) : null,
  }))
}

function choiceProblem(
  widget: WidgetDef,
  result: Result,
  roles: DataRole[],
  own: DataRole,
  column: string,
  kind: ColumnKind,
): string | null {
  const ys = asArray(widget.y)
  const holder = roles.find((other) => other !== own && columnsIn(widget, other.role).includes(column))
  if (holder) return `Used as ${holder.usedAs}`
  if (own.numeric && kind !== 'number') return numberProblem(own, column, kind)
  const adds = own.multiple && !ys.includes(column) && ys.length > 0
  if (adds && widget.series) return 'Split by draws one value; set Split by to None to add another'
  if (own.role === 'series' && widget.series !== column) return seriesProblem(widget, result, own, column)
  return null
}

function numberProblem(own: DataRole, column: string, kind: ColumnKind) {
  const takes = own.role === 'y' ? 'a value is a number' : `${own.label} takes a number`
  return `${column} holds ${KIND_LABEL[kind].toLowerCase()}; ${takes}`
}

function seriesProblem(widget: WidgetDef, result: Result, own: DataRole, column: string): string | null {
  const values = roleLabel(widget, 'y')
  if (asArray(widget.y).length > 1) return `${own.label} takes one value; keep one in ${values} first`
  if (widget.limit !== undefined) return 'Top rows ranks whole bars; clear it in Behaviour to split'
  const count = new Set(result.rows.map((row) => String(row[column]))).size
  const most = widget.type === 'cohort' ? MAX_COHORT_PERIODS : MAX_SERIES
  if (count > most) return `${column} has ${count} values; ${own.label} keeps to ${most}`
  return null
}

function columnsIn(widget: WidgetDef, name: ColumnRole): string[] {
  if (name === 'y') return asArray(widget.y)
  const column = widget[name]
  return column === undefined ? [] : [column]
}

function roleLabel(widget: WidgetDef, name: ColumnRole) {
  return dataRoles(widget.type).find((candidate) => candidate.role === name)?.label ?? name
}
