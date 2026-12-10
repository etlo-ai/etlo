export interface ChatSubject {
  dashboard: string | undefined
  opened: string | undefined
}

export type ChatSubjectEvent =
  | { type: 'view-shown'; openDashboard: string | undefined }
  | { type: 'dashboard-picked'; dashboard: string | undefined }

export function chatSubjectReducer(subject: ChatSubject, event: ChatSubjectEvent): ChatSubject {
  switch (event.type) {
    case 'view-shown':
      if (event.openDashboard === subject.opened) return subject
      return { dashboard: subjectOnScreen(subject, event.openDashboard), opened: event.openDashboard }
    case 'dashboard-picked':
      return { dashboard: event.dashboard, opened: subject.opened }
  }
}

export function subjectOnScreen(subject: ChatSubject, openDashboard: string | undefined): string | undefined {
  if (openDashboard === subject.opened) return subject.dashboard
  return openDashboard ?? subject.dashboard
}
