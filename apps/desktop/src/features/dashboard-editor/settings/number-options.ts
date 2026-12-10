import { asArray } from '~/features/dashboard/widgets/chart-series'
import { COHORT_FORMAT } from '~/features/dashboard/widgets/cohort'
import type { PrintStyle } from '~/features/dashboard/widgets/print-style'
import { scatterMeasures } from '~/features/dashboard/widgets/scatter'
import type { ValueFormat, WidgetDef, WidgetType } from '~/lib/engine'

type Columns = WidgetDef['columns']

export type NumberOptions = PrintStyle

type AllNumberOptions = { [K in keyof Required<NumberOptions>]: NumberOptions[K] }

export const takesUnit = (format: ValueFormat | undefined) => format === undefined || format === 'number'

export const defaultFormat = (type: WidgetType): ValueFormat => (type === 'cohort' ? COHORT_FORMAT : 'number')

export function withFormat(options: NumberOptions, format: ValueFormat): NumberOptions {
  return { ...options, format, unit: takesUnit(format) ? options.unit : undefined }
}

export function numberColumns(widget: WidgetDef): string[] {
  if (widget.type === 'table') return []
  if (widget.type === 'scatter') return scatterMeasures(widget)
  const values = widget.type === 'kpi' ? ['value'] : asArray(widget.y)
  if (values.length > 1) return values
  return values.filter((name) => Object.keys(ownNumbers(widget.columns, name)).length > 0)
}

const OPTION_NAMES = {
  format: 'format',
  decimals: 'decimals',
  compact: 'large numbers',
  unit: 'unit',
} as const

export function inheritsWidgetNumbers(widget: WidgetDef, name: string): boolean {
  return widget.type !== 'scatter' || asArray(widget.y).includes(name)
}

export function overrideSummary(
  own: NumberOptions,
  { inherits = true }: { inherits?: boolean } = {},
): string {
  const names = Object.entries(OPTION_NAMES).flatMap(([field, name]) =>
    own[field as keyof NumberOptions] === undefined ? [] : [name],
  )
  const last = names.pop()
  if (last === undefined) return inherits ? 'As the widget' : 'Plain number'
  return names.length === 0 ? `Own ${last}` : `Own ${names.join(', ')} and ${last}`
}

export const widgetNumbers = ({ format, decimals, compact, unit }: WidgetDef): AllNumberOptions => ({
  format,
  decimals,
  compact,
  unit,
})

export function ownNumbers(columns: Columns, name: string): NumberOptions {
  const { format, decimals, compact, unit } = columns?.[name] ?? {}
  return definedOnly({ format, decimals, compact, unit })
}

export function withColumnNumbers(columns: Columns, name: string, options: NumberOptions): Columns {
  const { [name]: config = {}, ...others } = columns ?? {}
  const { format: _format, decimals: _decimals, compact: _compact, unit: _unit, ...rest } = config
  const next = { ...rest, ...definedOnly(options) }
  const kept = Object.keys(next).length > 0 ? { ...others, [name]: next } : others
  return Object.keys(kept).length > 0 ? kept : undefined
}

function definedOnly(options: NumberOptions): NumberOptions {
  return Object.fromEntries(Object.entries(options).filter(([, value]) => value !== undefined))
}
