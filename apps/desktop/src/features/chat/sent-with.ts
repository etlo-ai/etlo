import type { AskedAbout } from '~/features/chat/chat-threads-reducer'
import { askedFromExplore, type SentFromExplore } from '~/features/explore/explore-chat'
import type { ExploreChatSnapshot } from '~/features/explore/explore-chat-store'
import type { EditorAgentRequest } from '~/features/shell/editor-request-store'

interface OnScreen {
  dashboardId: string | undefined
  editor: EditorAgentRequest | undefined
  explore: ExploreChatSnapshot | null
}

type SentWith = { editor: EditorAgentRequest } | { explore: SentFromExplore } | Record<string, never>

export function sentWith(onScreen: OnScreen, about: AskedAbout | undefined): SentWith {
  if (about?.kind === 'editor') return { editor: about.request }
  if (onScreen.editor) return { editor: onScreen.editor }
  const matchingExplore =
    onScreen.dashboardId !== undefined && onScreen.explore?.dashboardId === onScreen.dashboardId
      ? onScreen.explore.view
      : null
  const explore = askedFromExplore(matchingExplore, about?.kind === 'point' ? about.point : undefined)
  return explore ? { explore } : {}
}
