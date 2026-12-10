import { expect, test } from 'bun:test'
import {
  chatThreadsReducer,
  initialChatThreads,
  STILL_ANSWERING,
  type ChatThreadsEvent,
  type SessionOnScreen,
  type SessionReading,
} from '~/features/chat/chat-threads-reducer'
import { reducerTester } from '~/lib/reducer-tester'
import { assertChatThreadsInvariants, reduceAndCheck } from '~/testing/reducer-invariants'

const checkedChatThreadsReducer = reduceAndCheck(chatThreadsReducer, assertChatThreadsInvariants)

function chat(...events: ChatThreadsEvent[]) {
  return reducerTester(checkedChatThreadsReducer, initialChatThreads).send(...events)
}

function onScreen(reading: Partial<SessionReading> = {}): SessionOnScreen {
  return { kind: 'open', empty: false, answering: false, thread: undefined, ...reading }
}

const withMessages = onScreen()
const emptyChat = onScreen({ empty: true })
const answering = onScreen({ answering: true })
const noSession: SessionOnScreen = { kind: 'none' }

const asked = (text: string, fresh: boolean, session: SessionOnScreen): ChatThreadsEvent => ({
  type: 'asked',
  text,
  fresh,
  session,
})

const prefilled = (text: string, fresh: boolean, session: SessionOnScreen): ChatThreadsEvent => ({
  type: 'prefill-started',
  text,
  fresh,
  session,
})

const opened = (session: SessionOnScreen): ChatThreadsEvent => ({ type: 'session-opened', session })
const shown = (session: SessionOnScreen = withMessages): ChatThreadsEvent => ({
  type: 'composer-rendered',
  shown: true,
  session,
})
const covered = (session: SessionOnScreen = withMessages): ChatThreadsEvent => ({
  type: 'composer-rendered',
  shown: false,
  session,
})
const newChatPressed = (session: SessionOnScreen): ChatThreadsEvent => ({ type: 'new-chat-pressed', session })
const picked = (id: string, session: SessionOnScreen = noSession): ChatThreadsEvent => ({
  type: 'thread-picked',
  id,
  session,
})
const typed = (text: string): ChatThreadsEvent => ({ type: 'draft-typed', text })
const deleted = (id: string, session: SessionOnScreen): ChatThreadsEvent => ({
  type: 'thread-deleted',
  id,
  session,
})

test('a prompt goes to the chat on screen', () => {
  const state = chat(asked('Why did churn rise?', false, withMessages))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.effects()).toEqual([{ type: 'send', text: 'Why did churn rise?' }])
})

test('a prompt asked for a new chat leaves a chat that has messages, stopping its answer, and is sent in the fresh one once it opens', () => {
  const state = chat(asked('Fix the Stripe sync', true, withMessages))
  expect(state.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(state.effects()).toEqual([{ type: 'stop-answer' }])
  state.send(opened(emptyChat))
  expect(state.effects()).toEqual([{ type: 'stop-answer' }, { type: 'send', text: 'Fix the Stripe sync' }])
})

test('a prompt that arrives while a stored thread loads, or after one failed to open, is sent in a new chat', () => {
  const state = chat(picked('thread-7'), asked('Why did churn rise?', false, noSession))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  state.send(opened(emptyChat))
  expect(state.effects()).toEqual([{ type: 'send', text: 'Why did churn rise?' }])
})

test('a prompt asked for a new chat stays in the chat on screen while that one is still empty', () => {
  const state = chat(asked('Fix the Stripe sync', true, emptyChat))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.effects()).toEqual([{ type: 'send', text: 'Fix the Stripe sync' }])
})

test('New chat on an empty chat does nothing', () => {
  const state = chat(newChatPressed(emptyChat))
  expect(state.state()).toBe(initialChatThreads)
  expect(state.effects()).toEqual([])
})

test('focus-requested focuses the composer once shown, even on an empty chat', () => {
  const state = chat({ type: 'focus-requested' }, shown(emptyChat))
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
  expect(state.state().waiting.focus).toBe(false)
})

test('New chat opens a fresh chat once the one on screen has messages, whether its turn finished, was stopped or failed, and stops whatever still runs in the one it leaves', () => {
  const state = chat(newChatPressed(withMessages))
  expect(state.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(state.effects()).toEqual([{ type: 'stop-answer' }])
})

test('New chat while the agent answers says so and stays on that chat', () => {
  const state = chat(newChatPressed(answering))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.effects()).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])
})

test('an external ask or prefill while the agent answers is refused with the same toast and stays on that chat', () => {
  const askSame = chat(asked('Why did churn rise?', false, answering))
  expect(askSame.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(askSame.effects()).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])

  const askFresh = chat(asked('Fix the Stripe sync', true, answering))
  expect(askFresh.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(askFresh.effects()).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])

  const prefill = chat(prefilled('Add a filter for ', true, answering))
  expect(prefill.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(prefill.state().draft).toBe('')
  expect(prefill.effects()).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])
})

test('New chat while a stored thread loads, or after one failed to open, opens a fresh chat at once', () => {
  const state = chat(picked('thread-7'), newChatPressed(noSession))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
})

test('a prefill replaces what was typed in the chat on screen and takes the focus once the composer has rendered it', () => {
  const state = chat(typed('half a thought'), prefilled('Add a filter for ', false, withMessages))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.state().draft).toBe('Add a filter for ')
  expect(state.effects()).toEqual([])
  state.send(shown())
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
  expect(state.state().waiting.focus).toBe(false)
})

test('a prefill for the chat on screen waits for a thread that loads, as nothing is sent until the user finishes it', () => {
  const state = chat(picked('thread-7'), prefilled('Add a filter for ', false, noSession), shown(noSession))
  expect(state.state().selection).toEqual({ kind: 'thread', id: 'thread-7' })
  expect(state.state().draft).toBe('Add a filter for ')
  expect(state.effects()).toEqual([])
  state.send(opened(withMessages), shown())
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
  expect(state.state().draft).toBe('Add a filter for ')
})

test('a prefill asked for a new chat leaves a chat that has messages, and one that has not opened', () => {
  const leftChat = chat(prefilled('Build a connector for ', true, withMessages))
  expect(leftChat.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(leftChat.state().draft).toBe('Build a connector for ')
  leftChat.send(opened(emptyChat), shown(emptyChat))
  expect(leftChat.effects()).toEqual([{ type: 'stop-answer' }, { type: 'focus-composer' }])

  const leftLoadingThread = chat(picked('thread-7'), prefilled('Build a connector for ', true, noSession))
  expect(leftLoadingThread.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(leftLoadingThread.state().draft).toBe('Build a connector for ')
})

test('a prefill asked for a new chat stays in the chat on screen while that one is still empty', () => {
  const state = chat(prefilled('Build a connector for ', true, emptyChat), shown(emptyChat))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.state().draft).toBe('Build a connector for ')
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
})

test('what was typed stays behind when the panel leaves the chat it was typed in', () => {
  const typedIn = () => chat(typed('half a thought'))
  expect(typedIn().send(newChatPressed(withMessages)).state().draft).toBe('')
  expect(typedIn().send(picked('thread-7')).state().draft).toBe('')
  expect(
    typedIn()
      .send(asked('Fix the Stripe sync', true, withMessages))
      .state().draft,
  ).toBe('')
})

test('a prefill still waiting for a thread goes to the chat that opens in its place', () => {
  const state = chat(
    picked('thread-7'),
    prefilled('Add a filter for ', false, noSession),
    asked('Why did churn rise?', false, noSession),
  )
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.state().draft).toBe('Add a filter for ')
  state.send(opened(emptyChat), shown(emptyChat))
  expect(state.effects()).toEqual([{ type: 'send', text: 'Why did churn rise?' }, { type: 'focus-composer' }])
})

test('a message sent from the composer empties it, and a prompt sent from elsewhere leaves what was typed', () => {
  expect(chat(typed('half a thought'), { type: 'message-sent' }).state().draft).toBe('')
  const elsewhere = chat(typed('half a thought'), asked('Why did churn rise?', false, withMessages))
  expect(elsewhere.state().draft).toBe('half a thought')
})

test('a request acts once: a session that remounts, or one opened later, is not handed it again', () => {
  const state = chat(asked('Why did churn rise?', false, withMessages))
  state.send(opened(withMessages), shown())
  state.send(picked('thread-7', withMessages), opened(withMessages), shown())
  expect(state.effects()).toEqual([{ type: 'send', text: 'Why did churn rise?' }, { type: 'stop-answer' }])

  const waited = chat(
    asked('Fix the Stripe sync', true, withMessages),
    prefilled('Build a connector for ', false, noSession),
    opened(emptyChat),
    shown(emptyChat),
    opened(emptyChat),
    shown(emptyChat),
  )
  expect(waited.effects()).toEqual([
    { type: 'stop-answer' },
    { type: 'send', text: 'Fix the Stripe sync' },
    { type: 'focus-composer' },
  ])
})

test('a session that opens or renders for a chat the panel has since left is handed nothing', () => {
  const state = chat(
    asked('Fix the Stripe sync', true, withMessages),
    prefilled('Add a filter for ', false, noSession),
    opened(noSession),
    shown(noSession),
  )
  expect(state.effects()).toEqual([{ type: 'stop-answer' }])
  expect(state.state().waiting).toEqual({ prompts: [{ text: 'Fix the Stripe sync' }], focus: true })
})

test('picking another chat leaves the one on screen and stops whatever still runs there', () => {
  const state = chat(picked('thread-7', withMessages))
  expect(state.state().selection).toEqual({ kind: 'thread', id: 'thread-7' })
  expect(state.effects()).toEqual([{ type: 'stop-answer' }])
})

test('with no session on screen, a prompt is sent in a new chat and New chat opens one, with nothing to stop', () => {
  const asking = chat(asked('Why did churn rise?', false, noSession))
  expect(asking.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(asking.send(opened(emptyChat)).effects()).toEqual([{ type: 'send', text: 'Why did churn rise?' }])
  const pressed = chat(newChatPressed(noSession))
  expect(pressed.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(pressed.effects()).toEqual([])
})

test('deleting the thread on screen moves the panel to a fresh chat, even while the agent answers in it, and stops that answer', () => {
  const state = chat(picked('thread-7'), deleted('thread-7', answering))
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.effects()).toEqual([{ type: 'stop-answer' }])
})

test('deleting the thread a new chat was answered into moves the panel to a fresh chat', () => {
  const state = chat(deleted('thread-3', onScreen({ thread: 'thread-3' })))
  expect(state.state().selection).toEqual({ kind: 'new', n: 1 })
})

test('deleting a chat that is not the one on screen leaves the panel where it is', () => {
  const onThread = chat(picked('thread-7'), typed('half a thought'), deleted('thread-3', withMessages))
  expect(onThread.state().selection).toEqual({ kind: 'thread', id: 'thread-7' })
  expect(onThread.state().draft).toBe('half a thought')
  const onNewChat = chat(deleted('thread-3', onScreen({ thread: 'thread-9' })))
  expect(onNewChat.state()).toBe(initialChatThreads)
  const unanswered = chat(deleted('thread-3', emptyChat))
  expect(unanswered.state()).toBe(initialChatThreads)
})

test("a prefill started while the editor's Settings cover the chat fills the composer and waits for the chat to show to take the focus", () => {
  const state = chat(prefilled('Add a filter for ', false, withMessages), covered())
  expect(state.state().draft).toBe('Add a filter for ')
  expect(state.effects()).toEqual([])
  state.send(covered())
  expect(state.effects()).toEqual([])
  state.send(shown())
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
  expect(state.state().draft).toBe('Add a filter for ')
  state.send(covered(), shown())
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
})

test('a covered chat is handed its prompts and keeps only the focus for later', () => {
  const state = chat(
    prefilled('Add a filter for ', false, withMessages),
    covered(),
    asked('Show it as a line', false, withMessages),
  )
  expect(state.effects()).toEqual([{ type: 'send', text: 'Show it as a line' }])
  expect(state.state().waiting.focus).toBe(true)
})

test('a prefill that waits for the chat to show keeps its text when a prompt moves the chat on', () => {
  const state = chat(
    prefilled('Add a filter for ', false, noSession),
    asked('Show it as a line', false, noSession),
  )
  expect(state.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(state.state().draft).toBe('Add a filter for ')
})

test("the chat and what was typed are still there after the agent's setup took the chat's place", () => {
  const state = chat(picked('thread-7'), opened(withMessages), typed('half a thought'), opened(withMessages))
  expect(state.state().selection).toEqual({ kind: 'thread', id: 'thread-7' })
  expect(state.state().draft).toBe('half a thought')
})

test("what was typed before the agent's setup took the chat's place stays behind when the panel then moves on", () => {
  const state = chat(typed('half a thought'), newChatPressed(noSession))
  expect(state.state().selection).toEqual({ kind: 'new', n: 1 })
  expect(state.state().draft).toBe('')
})

test('a prefill put in the composer leaves an empty chat empty, so New chat still does nothing there', () => {
  const state = chat(
    prefilled('Add a filter for ', false, emptyChat),
    shown(emptyChat),
    newChatPressed(emptyChat),
  )
  expect(state.state().selection).toEqual({ kind: 'new', n: 0 })
  expect(state.effects()).toEqual([{ type: 'focus-composer' }])
})

test('nothing of the chats outlives the panel, so the next user in the window starts on an empty one', () => {
  const closed = chat(
    picked('thread-7'),
    typed('half a thought'),
    asked('Why did churn rise?', false, noSession),
    prefilled('Add a filter for ', false, withMessages),
    { type: 'panel-closed' },
  )
  expect(closed.state()).toEqual(initialChatThreads)
})

test("a prompt is sent while the editor's Settings cover the chat", () => {
  const state = chat(covered(), asked('Show it as a line', false, withMessages))
  expect(state.effects()).toEqual([{ type: 'send', text: 'Show it as a line' }])
})

const ABOUT_POINT = { kind: 'point' as const, point: { x: '2026-03-01', series: 'EMEA', value: 41200 } }
const whyAsked = (session: SessionOnScreen): ChatThreadsEvent => ({
  type: 'asked',
  text: 'Why is EMEA 41,200 in Mar 2026?',
  fresh: false,
  session,
  about: ABOUT_POINT,
})

test('a prompt asked about something is sent with it', () => {
  expect(chat(whyAsked(withMessages)).effects()).toEqual([
    { type: 'send', text: 'Why is EMEA 41,200 in Mar 2026?', about: ABOUT_POINT },
  ])
})

test('a prompt that waits for its chat to open keeps what it was asked about', () => {
  const state = chat(whyAsked(noSession), opened(emptyChat))
  expect(state.effects()).toEqual([
    { type: 'send', text: 'Why is EMEA 41,200 in Mar 2026?', about: ABOUT_POINT },
  ])
})
