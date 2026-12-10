import type { SentFromExplore } from '~/features/explore/explore-chat'

export function createExploreChatStore() {
  let active: (() => SentFromExplore) | null = null
  return {
    getSnapshot: (): SentFromExplore | null => active?.() ?? null,
    attach: (read: () => SentFromExplore) => {
      active = read
      return () => {
        if (active === read) active = null
      }
    },
  }
}

export const exploreChatStore = createExploreChatStore()
