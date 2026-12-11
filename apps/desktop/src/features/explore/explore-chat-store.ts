import type { SentFromExplore } from '~/features/explore/explore-chat'

export interface ExploreChatSnapshot {
  dashboardId: string
  view: SentFromExplore
}

export function createExploreChatStore() {
  let active: (() => ExploreChatSnapshot) | null = null
  return {
    getSnapshot: (): ExploreChatSnapshot | null => active?.() ?? null,
    attach: (read: () => ExploreChatSnapshot) => {
      active = read
      return () => {
        if (active === read) active = null
      }
    },
  }
}

export const exploreChatStore = createExploreChatStore()
