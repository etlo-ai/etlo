import { displayValue } from '~/features/dashboard/drill/drill-actions'
import { asArray, type Result } from '~/features/dashboard/widgets/chart-series'
import { scatterMeasures } from '~/features/dashboard/widgets/scatter'
import type { WidgetDef } from '~/lib/engine'
import { humanize } from '~/lib/format'

type Columns = WidgetDef['columns']
type ColumnConfig = NonNullable<Columns>[string]
export type ComboMark = NonNullable<ColumnConfig['mark']>

interface ComboChoice {
  mark: ComboMark
  axis: 'left' | 'right'
}

export interface SeriesEntry {
  key: string
  label: string
  placeholder: string
  combo: ComboChoice | null
  dashed: boolean | null
}

function cleanColumn(config: ColumnConfig): ColumnConfig | undefined {
  const kept = Object.fromEntries(Object.entries(config).filter(([, value]) => value !== undefined))
  return Object.keys(kept).length > 0 ? (kept as ColumnConfig) : undefined
}

function withColumnConfig(columns: Columns, key: string, config: ColumnConfig | undefined): Columns {
  const { [key]: _previous, ...others } = columns ?? {}
  const next = config ? { ...others, [key]: config } : others
  return Object.keys(next).length > 0 ? next : undefined
}

function yColumnsOf(widget: WidgetDef, resultColumns: readonly { name: string }[]): string[] {
  const named = asArray(widget.y)
  if (named.length > 0) return named
  const x = widget.x ?? resultColumns[0]?.name
  return resultColumns.map((column) => column.name).filter((name) => name !== x)
}

export function withColumnLabel(columns: Columns, key: string, value: string): Columns {
  const current = columns?.[key] ?? {}
  const label = value.trim() === '' ? undefined : value
  return withColumnConfig(columns, key, cleanColumn({ ...current, label }))
}

export function withSeriesDashed(columns: Columns, key: string, dashed: boolean): Columns {
  const current = columns?.[key] ?? {}
  return withColumnConfig(columns, key, cleanColumn({ ...current, dashed: dashed || undefined }))
}

function nextMark(current: ColumnConfig['mark'], patch: ComboMark | undefined, defaultMark: ComboMark) {
  if (patch === undefined) return current
  return patch === defaultMark ? undefined : patch
}

function nextAxis(current: ColumnConfig['axis'], patch: 'left' | 'right' | undefined) {
  if (patch === undefined) return current
  return patch === 'right' ? 'right' : undefined
}

export function withSeriesCombo(
  widget: WidgetDef,
  resultColumns: readonly { name: string }[],
  key: string,
  patch: { mark?: ComboMark; axis?: 'left' | 'right' },
): Partial<WidgetDef> {
  const current = widget.columns?.[key] ?? {}
  const defaultMark: ComboMark = widget.type === 'bar' ? 'bar' : 'line'
  const mark = nextMark(current.mark, patch.mark, defaultMark)
  const axis = nextAxis(current.axis, patch.axis)
  const effectiveMark = mark ?? defaultMark
  const dashed = effectiveMark === 'bar' ? undefined : current.dashed
  const columns = withColumnConfig(widget.columns, key, cleanColumn({ ...current, mark, axis, dashed }))
  if (widget.y !== undefined || (mark === undefined && axis === undefined)) return { columns }
  const ys = yColumnsOf(widget, resultColumns)
  return { columns, y: ys.length === 1 ? ys[0] : ys }
}

function savedLabelKeys(columns: Columns, resultNames: ReadonlySet<string>): string[] {
  const keys: string[] = []
  for (const [key, config] of Object.entries(columns ?? {})) {
    if (config.label && !resultNames.has(key)) keys.push(key)
  }
  return keys
}

function seriesValueKeys(widget: WidgetDef, result: Result | null | undefined): string[] {
  const column = widget.series
  if (!column) return []
  const seen = new Set<string>()
  for (const row of result?.rows ?? []) seen.add(String(row[column] ?? '(none)'))
  const resultNames = new Set((result?.columns ?? []).map((item) => item.name))
  for (const key of savedLabelKeys(widget.columns, resultNames)) seen.add(key)
  return [...seen]
}

function hasComboOverride(columns: Record<string, ColumnConfig>, name: string) {
  return columns[name]?.mark !== undefined || columns[name]?.axis !== undefined
}

function cartesianEntry(
  key: string,
  config: ColumnConfig | undefined,
  type: WidgetDef['type'],
  defaultMark: ComboMark,
  allowCombo: boolean,
): SeriesEntry {
  const col = config ?? {}
  const effectiveMark = col.mark ?? defaultMark
  const canDash = type === 'area' || effectiveMark === 'line'
  return {
    key,
    label: col.label ?? '',
    placeholder: humanize(key),
    combo: allowCombo ? { mark: effectiveMark, axis: col.axis ?? 'left' } : null,
    dashed: canDash ? Boolean(col.dashed) : null,
  }
}

function cartesianEntries(widget: WidgetDef, resultColumns: readonly { name: string }[]): SeriesEntry[] {
  const columns = widget.columns ?? {}
  const ys = yColumnsOf(widget, resultColumns)
  const defaultMark: ComboMark = widget.type === 'bar' ? 'bar' : 'line'
  const supportsCombo = widget.type === 'bar' || widget.type === 'line'
  const allowCombo = supportsCombo && (ys.length > 1 || ys.some((name) => hasComboOverride(columns, name)))
  return ys.map((key) => cartesianEntry(key, columns[key], widget.type, defaultMark, allowCombo))
}

function splitSeriesEntries(widget: WidgetDef, result: Result | null | undefined): SeriesEntry[] {
  const columns = widget.columns ?? {}
  const canDash = widget.type === 'line' || widget.type === 'area'
  return seriesValueKeys(widget, result).map((key) => ({
    key,
    label: columns[key]?.label ?? '',
    placeholder: key,
    combo: null,
    dashed: canDash ? Boolean(columns[key]?.dashed) : null,
  }))
}

function categoryEntries(widget: WidgetDef, result: Result | null | undefined): SeriesEntry[] {
  const x = widget.x ?? result?.columns[0]?.name
  if (!result || x === undefined) return []
  const keys = new Set(result.rows.map((row) => displayValue(row[x])))
  return [...keys].map((key) => ({
    key,
    label: widget.columns?.[key]?.label ?? '',
    placeholder: key,
    combo: null,
    dashed: null,
  }))
}

function scatterEntries(widget: WidgetDef, result: Result | null | undefined): SeriesEntry[] {
  const axes = scatterMeasures(widget).map((key) => ({
    key,
    label: widget.columns?.[key]?.label ?? '',
    placeholder: humanize(key),
    combo: null,
    dashed: null,
  }))
  return [...axes, ...splitSeriesEntries(widget, result)]
}

export function seriesEntries(widget: WidgetDef, result: Result | null | undefined): SeriesEntry[] {
  if (widget.type === 'table' || widget.type === 'kpi') return []
  if (widget.type === 'scatter') return scatterEntries(widget, result)
  if (widget.series) return splitSeriesEntries(widget, result)
  const resultColumns = result?.columns ?? []
  switch (widget.type) {
    case 'bar':
    case 'line':
    case 'area':
      return cartesianEntries(widget, resultColumns)
    case 'pie':
    case 'funnel':
    case 'waterfall':
      return categoryEntries(widget, result)
    case 'pivot':
    case 'cohort':
      return []
  }
}
