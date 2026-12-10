import { chatSubjectReducer, subjectOnScreen, type ChatSubject } from '~/features/chat/chat-subject-reducer'
import { createStore } from '~/lib/store'

const initialSubject: ChatSubject = { dashboard: undefined, opened: undefined }

function createChatSubjectStore(initial: ChatSubject = initialSubject) {
  return createStore(initial, (read, publish) => ({
    viewShown: (openDashboard: string | undefined) =>
      publish(chatSubjectReducer(read(), { type: 'view-shown', openDashboard })),
    pickDashboard: (dashboard: string | undefined) =>
      publish(chatSubjectReducer(read(), { type: 'dashboard-picked', dashboard })),
    subjectFor: (openDashboard: string | undefined) => subjectOnScreen(read(), openDashboard),
  }))
}

export const chatSubjectStore = createChatSubjectStore()
