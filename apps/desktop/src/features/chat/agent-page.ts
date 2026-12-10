import { contextCardOpen } from '~/features/chat/chat-context-card-store'
import { subjectOnScreen } from '~/features/chat/chat-subject-reducer'
import { chatSubjectStore } from '~/features/chat/chat-subject-store'
import { requestNewChat } from '~/features/chat/chat-threads'
import { useSelector, useStore } from '~/lib/effect-store'
import type { Overview } from '~/lib/engine'

interface AgentPageOptions {
  showing: boolean
  openDashboard: string | undefined
  dashboards: Overview['dashboards'] | undefined
  show: () => void
}

export function useAgentPage({ showing, openDashboard, dashboards, show }: AgentPageOptions) {
  const about = useSelector(chatSubjectStore, (subject) => subjectOnScreen(subject, openDashboard))
  const subjectExists = dashboards?.some((dashboard) => dashboard.id === about)
  const pageDashboard = subjectExists ? about : undefined
  const cardOpen = useStore(contextCardOpen)
  const toggleCard = contextCardOpen.toggle
  const startNewChat = () => {
    show()
    requestNewChat()
  }
  return {
    dashboardId: showing ? pageDashboard : openDashboard,
    pickDashboard: chatSubjectStore.pickDashboard,
    cardOpen,
    toggleCard,
    startNewChat,
  }
}
