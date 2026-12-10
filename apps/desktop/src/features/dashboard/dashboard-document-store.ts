import { HEIGHT_LABEL, resized, sameLayout, WIDTH_LABEL } from '~/features/dashboard/blocks'
import type { BlockLayout } from '~/lib/engine'
import { createStore } from '~/lib/store'

interface DashboardDocumentState {
  dragging: boolean
  announcement: string
  gestureLayout: BlockLayout[] | null
}

const INITIAL_DOCUMENT_STATE: DashboardDocumentState = {
  dragging: false,
  announcement: '',
  gestureLayout: null,
}

export function createMeasuredWidthStore(initialWidth?: number) {
  return createStore(initialWidth as number | undefined, (_read, publish) => ({
    measure: (width: number) => publish(width),
  }))
}

export function resizeAnnouncement(
  title: string,
  size: Partial<Omit<BlockLayout, 'id'>>,
): string | undefined {
  if (size.width) return `${title} is now ${WIDTH_LABEL[size.width]} width.`
  if (size.height) return `${title} is now ${HEIGHT_LABEL[size.height].toLowerCase()}.`
  return undefined
}

export function createDashboardDocumentStore() {
  return createStore(INITIAL_DOCUMENT_STATE, (read, publish) => {
    function finishGesture(
      commit: boolean,
      baseLayout: BlockLayout[],
      onLayoutChange: (layout: BlockLayout[]) => void,
    ) {
      const current = read()
      const nextLayout = current.gestureLayout
      publish({ ...current, dragging: false, gestureLayout: null })
      if (commit && nextLayout && !sameLayout(nextLayout, baseLayout)) onLayoutChange(nextLayout)
    }

    return {
      startDrag: (layout: BlockLayout[]) => {
        const current = read()
        publish({ ...current, dragging: true, gestureLayout: layout })
      },
      previewLayout: (gestureLayout: BlockLayout[]) => {
        const current = read()
        publish({ ...current, gestureLayout })
      },
      endDrag: (
        canceled: boolean,
        baseLayout: BlockLayout[],
        onLayoutChange: (layout: BlockLayout[]) => void,
      ) => finishGesture(!canceled, baseLayout, onLayoutChange),
      startResize: (layout: BlockLayout[]) => {
        const current = read()
        publish({ ...current, gestureLayout: layout })
      },
      resize: (
        id: string,
        title: string,
        size: Partial<Omit<BlockLayout, 'id'>>,
        baseLayout: BlockLayout[],
        onLayoutChange: (layout: BlockLayout[]) => void,
      ) => {
        const current = read()
        const announcement = resizeAnnouncement(title, size) ?? current.announcement
        if (current.gestureLayout) {
          publish({ ...current, gestureLayout: resized(current.gestureLayout, id, size), announcement })
          return
        }
        publish({ ...current, announcement })
        const next = resized(baseLayout, id, size)
        if (next !== baseLayout) onLayoutChange(next)
      },
      endResize: (baseLayout: BlockLayout[], onLayoutChange: (layout: BlockLayout[]) => void) =>
        finishGesture(true, baseLayout, onLayoutChange),
    }
  })
}
