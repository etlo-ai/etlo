import { editorOpeningStore } from '~/features/dashboard-editor/draft/editor-opening-store'
import { requestToAdd, type ExploreControl } from '~/features/explore/missing-controls'
import { canEdit, useMe } from '~/lib/auth'

export type AskToAddControl = (control: ExploreControl) => void

interface AskedWidget {
  dashboardId: string
  widget: { id: string; title: string }
  onOpenDashboard: (target: { kind: 'dashboard'; id: string }) => void
}

export function useAskToAdd({
  dashboardId,
  widget,
  onOpenDashboard,
}: AskedWidget): AskToAddControl | undefined {
  const me = useMe()
  if (me.data === undefined || !canEdit(me.data.role)) return undefined
  return (control) => {
    const request = requestToAdd(control, widget.title)
    editorOpeningStore.ask({ dashboardId, widgetId: widget.id, request })
    onOpenDashboard({ kind: 'dashboard', id: dashboardId })
  }
}
