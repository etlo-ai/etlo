import { createStore } from '~/lib/store'

export interface ExploreDisplayState {
  showRawBehind: boolean
}

export function createExploreDisplayStore() {
  return createStore<ExploreDisplayState, { setShowRawBehind: (show: boolean) => void }>(
    { showRawBehind: true },
    (read, publish) => ({
      setShowRawBehind: (showRawBehind: boolean) => publish({ ...read(), showRawBehind }),
    }),
  )
}
