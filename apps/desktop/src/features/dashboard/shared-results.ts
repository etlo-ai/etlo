import { replaceEqualDeep } from '@tanstack/react-query'
import type { DashboardData, DashboardDef, WidgetData } from '~/lib/engine'

export function sharedWith<Answer extends { dashboard: DashboardDef; widgets: WidgetData[] }>(
  answer: Answer,
  drawn: DashboardData | undefined,
): Answer {
  if (!drawn) return answer
  return {
    ...answer,
    dashboard: replaceEqualDeep(drawn.dashboard, answer.dashboard),
    widgets: answer.widgets.map((widget) => {
      const before = drawn.widgets.find((result) => result.id === widget.id)
      return before ? replaceEqualDeep(before, widget) : widget
    }),
  }
}
