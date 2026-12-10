import type { SentFromExplore } from '~/features/explore/explore-chat'
import { exploreChatStore } from '~/features/explore/explore-chat-store'
import { useMountWith } from '~/lib/effect-store'

export function useShownToChat(view: SentFromExplore) {
  useMountWith(view, exploreChatStore.attach)
}
