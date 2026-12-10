import { createStore } from '~/lib/store'

interface EditorOpening {
  dashboardId: string
  widgetId: string
  request: string
}

function createEditorOpeningStore() {
  return createStore(null as EditorOpening | null, (read, publish) => {
    function waitingFor(dashboardId: string) {
      const opening = read()
      return opening?.dashboardId === dashboardId ? opening : null
    }
    return {
      ask: (opening: EditorOpening) => publish(opening),
      waitingFor,
      take: (dashboardId: string) => {
        const opening = waitingFor(dashboardId)
        if (opening) publish(null)
        return opening
      },
    }
  })
}

export const editorOpeningStore = createEditorOpeningStore()
