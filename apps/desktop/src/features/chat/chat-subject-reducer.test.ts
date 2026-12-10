import { expect, test } from 'bun:test'
import {
  chatSubjectReducer,
  subjectOnScreen,
  type ChatSubject,
  type ChatSubjectEvent,
} from '~/features/chat/chat-subject-reducer'

const run = (start: string | undefined, events: ChatSubjectEvent[]): ChatSubject =>
  events.reduce(chatSubjectReducer, { dashboard: start, opened: start })
const shown = (openDashboard: string | undefined): ChatSubjectEvent => ({ type: 'view-shown', openDashboard })
const picked = (dashboard: string | undefined): ChatSubjectEvent => ({ type: 'dashboard-picked', dashboard })

test('a dashboard just opened becomes what the chat is about, over one picked on the card', () => {
  const subject = run('sales', [picked('marketing'), shown('finance')])
  expect(subjectOnScreen(subject, 'finance')).toBe('finance')
})

test('in the render that opens a dashboard, before the reducer hears of it, the chat is already about it', () => {
  const subject = run('sales', [picked('marketing')])
  expect(subjectOnScreen(subject, 'finance')).toBe('finance')
})

test('leaving a dashboard for a view without one keeps what the chat was about', () => {
  const subject = run('sales', [shown(undefined)])
  expect(subjectOnScreen(subject, undefined)).toBe('sales')
})

test('coming back to the dashboard left takes the chat back from one picked on the card meanwhile', () => {
  const subject = run('sales', [shown(undefined), picked('marketing'), shown('sales')])
  expect(subjectOnScreen(subject, 'sales')).toBe('sales')
})

test('a dashboard picked on the card is what the chat is about while the same one stays open', () => {
  const subject = run('sales', [picked('marketing'), shown('sales')])
  expect(subjectOnScreen(subject, 'sales')).toBe('marketing')
})

test('the card can pick none, and the chat is then about no dashboard', () => {
  const subject = run('sales', [picked(undefined), shown(undefined)])
  expect(subjectOnScreen(subject, undefined)).toBeUndefined()
})

test('what the render shows before the view is heard is what the reducer works out once it is', () => {
  for (const before of [
    run('sales', []),
    run('sales', [picked('marketing')]),
    run('sales', [shown(undefined)]),
  ]) {
    for (const open of ['sales', 'finance', undefined]) {
      expect(subjectOnScreen(before, open)).toBe(chatSubjectReducer(before, shown(open)).dashboard)
    }
  }
})

test('hearing of the view already heard changes nothing, so it renders nothing again', () => {
  const subject = run('sales', [])
  expect(chatSubjectReducer(subject, shown('sales'))).toBe(subject)
})
