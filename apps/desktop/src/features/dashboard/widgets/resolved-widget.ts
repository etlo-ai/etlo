import type { WidgetData, WidgetDef } from '~/lib/engine'

export function resolvedWidget(widget: WidgetDef, data: WidgetData | undefined): WidgetDef {
  return data?.resolved ? { ...widget, ...data.resolved } : widget
}
