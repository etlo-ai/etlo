import type { SentFromExplore } from '~/features/explore/explore-chat'
import { exploreChatStore } from '~/features/explore/explore-chat-store'
import { useMountWith } from '~/lib/effect-store'
import { useTabActive } from '~/lib/tab-active'

export function useShownToChat(dashboardId: string | undefined, view: SentFromExplore) {
  const tabActive = useTabActive()
  useMountWith(
    { dashboardId: dashboardId ?? '', view },
    exploreChatStore.attach,
    tabActive && dashboardId !== undefined,
  )
}
