import type { WidgetDef } from '~/lib/engine'
import { humanize } from '~/lib/format'

type Columns = WidgetDef['columns']
type ColumnConfig = NonNullable<Columns>[string]

export interface ListedColumn {
  name: string
  shown: boolean
}

export function columnList(widget: WidgetDef, names: readonly string[]): ListedColumn[] {
  const shown = shownColumns(widget, names)
  const hidden = names.filter((name) => !shown.includes(name))
  return [...shown.map((name) => ({ name, shown: true })), ...hidden.map((name) => ({ name, shown: false }))]
}

export function columnLabel(widget: WidgetDef, name: string): string {
  return widget.columns?.[name]?.label ?? humanize(name)
}

export function shownColumns(widget: WidgetDef, names: readonly string[]): string[] {
  return widget.visible ? widget.visible.filter((name) => names.includes(name)) : [...names]
}

export function withShown(
  widget: WidgetDef,
  names: readonly string[],
  name: string,
  shown: boolean,
): string[] | undefined {
  const current = shownColumns(widget, names).filter((other) => other !== name)
  return visibleFor(names, shown ? [...current, name] : current)
}

export function withMoved(
  widget: WidgetDef,
  names: readonly string[],
  name: string,
  by: number,
): string[] | undefined {
  const order = shownColumns(widget, names)
  const at = order.indexOf(name)
  if (at === -1) return widget.visible
  order.splice(at, 1)
  order.splice(Math.max(0, Math.min(order.length, at + by)), 0, name)
  return visibleFor(names, order)
}

export function withDropped(
  widget: WidgetDef,
  names: readonly string[],
  order: readonly string[],
): string[] | undefined {
  const shown = shownColumns(widget, names)
  return visibleFor(
    names,
    order.filter((name) => shown.includes(name)),
  )
}

export function withColumn(columns: Columns, name: string, patch: Partial<ColumnConfig>): Columns {
  const { [name]: config = {}, ...others } = columns ?? {}
  const merged = { ...config, ...patch }
  const next = Object.fromEntries(Object.entries(merged).filter(([, value]) => value !== undefined))
  const kept = Object.keys(next).length > 0 ? { ...others, [name]: next } : others
  return Object.keys(kept).length > 0 ? kept : undefined
}

function visibleFor(names: readonly string[], order: readonly string[]): string[] | undefined {
  const all = order.length === names.length && order.every((name, i) => name === names[i])
  return all ? undefined : [...order]
}
