import type { NumberStyle, ValueFormat, WidgetDef } from '~/lib/engine'

export interface PrintStyle extends NumberStyle {
  format?: ValueFormat
}

export interface PrintStyleOptions {
  inherit?: boolean
}

export function printStyle(
  widget: WidgetDef,
  column: string,
  { inherit = true }: PrintStyleOptions = {},
): PrintStyle {
  const own = widget.columns?.[column]
  const fallback: PrintStyle = inherit ? widget : {}
  return {
    format: own?.format ?? fallback.format,
    decimals: own?.decimals ?? fallback.decimals,
    compact: own?.compact ?? fallback.compact,
    unit: own?.unit ?? fallback.unit,
  }
}

export function labelStyle(style: PrintStyle): PrintStyle {
  return { ...style, compact: style.compact ?? true }
}

export function tickStyle(style: PrintStyle): PrintStyle {
  return { format: style.format, compact: true }
}
