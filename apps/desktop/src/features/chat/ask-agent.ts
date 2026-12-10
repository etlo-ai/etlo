import { reportToChat } from '~/features/chat/chat-threads'
import type { AskedAbout } from '~/features/chat/chat-threads-reducer'
import { reportToShell } from '~/features/shell/shell'

export function askAgent(text: string) {
  reportToShell({ type: 'agent-called' })
  reportToChat({ type: 'asked', text, fresh: false })
}

export function askInNewChat(text: string) {
  reportToShell({ type: 'agent-called' })
  reportToChat({ type: 'asked', text, fresh: true })
}

export function prefillInNewChat(text: string) {
  reportToShell({ type: 'agent-called' })
  reportToChat({ type: 'prefill-started', text, fresh: true })
}

export function askFromEditor(text: string, about?: AskedAbout) {
  reportToShell({ type: 'agent-called-from-editor' })
  reportToChat({ type: 'asked', text, fresh: false, about })
}

export function prefillFromEditor(text: string) {
  reportToShell({ type: 'agent-called-from-editor' })
  reportToChat({ type: 'prefill-started', text, fresh: false })
}
