import {
  DEFAULT_PANEL_WIDTH,
  initialPanelWidth,
  panelWidthReducer,
} from '~/features/chat/panel-width-reducer'
import { createEffectStore } from '~/lib/effect-store'

export interface PanelWidthDeps {
  readWidth: () => number
  writeWidth: (width: number) => void
  initialRowWidth: () => number
  holdCursor: () => () => void
}

export function readSavedPanelWidth(raw: string | null) {
  const saved = Number(raw)
  return Number.isFinite(saved) && saved > 0 ? saved : DEFAULT_PANEL_WIDTH
}

export function createPanelWidthStore(deps: PanelWidthDeps) {
  let releaseCursor: (() => void) | undefined

  function release() {
    releaseCursor?.()
    releaseCursor = undefined
  }

  const store = createEffectStore(panelWidthReducer, () =>
    initialPanelWidth(deps.readWidth(), deps.initialRowWidth()),
  )
  const unmount = store.mount(() => ({
    'save-width': (_state, { width }) => {
      deps.writeWidth(Math.round(width))
      return undefined
    },
    'hold-resize-cursor': () => {
      if (!releaseCursor) releaseCursor = deps.holdCursor()
      return undefined
    },
    'release-resize-cursor': () => {
      release()
      return undefined
    },
  }))

  return {
    getSnapshot: store.getSnapshot,
    subscribe: store.subscribe,
    dispatch: store.dispatch,
    dispose: () => {
      release()
      unmount()
    },
  }
}
