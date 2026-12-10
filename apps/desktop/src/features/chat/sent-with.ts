import type { AskedAbout } from '~/features/chat/chat-threads-reducer'
import { askedFromExplore, type SentFromExplore } from '~/features/explore/explore-chat'
import type { EditorAgentRequest } from '~/features/shell/editor-request-store'

interface OnScreen {
  editor: EditorAgentRequest | undefined
  explore: SentFromExplore | null
}

type SentWith = { editor: EditorAgentRequest } | { explore: SentFromExplore } | Record<string, never>

export function sentWith(onScreen: OnScreen, about: AskedAbout | undefined): SentWith {
  if (about?.kind === 'editor') return { editor: about.request }
  if (onScreen.editor) return { editor: onScreen.editor }
  const explore = askedFromExplore(onScreen.explore, about?.kind === 'point' ? about.point : undefined)
  return explore ? { explore } : {}
}
