import { useInsertionEffect, useLayoutEffect, useRef } from 'react'
import type { Chat } from '@ai-sdk/react'
import type { ChatStatus } from 'ai'
import {
  chatThreadsReducer,
  focusWaits,
  initialChatThreads,
  sessionKey,
  type ChatThreadsEffect,
  type ChatThreadsEvent,
  type ChatThreadsState,
  type SessionOnScreen,
} from '~/features/chat/chat-threads-reducer'
import { createEffectStore, useSelector, useStore, type EffectHandlers } from '~/lib/effect-store'
import type { AgentUIMessage } from '~/lib/engine'
import { createStore } from '~/lib/store'

type SessionChat = Chat<AgentUIMessage>

export type ChatThreadsHandlers = EffectHandlers<ChatThreadsState, ChatThreadsEvent, ChatThreadsEffect>

interface HeldChat {
  key: string
  chat: SessionChat
}

const store = createEffectStore(chatThreadsReducer, () => initialChatThreads)

export type ChatSurface = 'hidden' | 'floating' | 'page' | 'docked'

export interface ActiveChatSession {
  sessionKey: string | undefined
  threadId: string | undefined
  fallbackTitle: string | undefined
  generating: boolean
  unread: boolean
  assistantCount: number
}

export interface ActiveChatSessionUpdate {
  sessionKey: string
  threadId: string | undefined
  fallbackTitle: string | undefined
  generating: boolean
  assistantCount: number
  shown: boolean
}

export const EMPTY_ACTIVE_SESSION: ActiveChatSession = {
  sessionKey: undefined,
  threadId: undefined,
  fallbackTitle: undefined,
  generating: false,
  unread: false,
  assistantCount: 0,
}

function sessionHasUnread(previous: ActiveChatSession, update: ActiveChatSessionUpdate): boolean {
  if (update.shown || previous.sessionKey !== update.sessionKey) return false
  if (previous.unread) return true
  return (previous.generating && !update.generating) || update.assistantCount > previous.assistantCount
}

export function nextActiveChatSession(
  previous: ActiveChatSession,
  update: ActiveChatSessionUpdate,
): ActiveChatSession {
  return {
    sessionKey: update.sessionKey,
    threadId: update.threadId,
    fallbackTitle: update.fallbackTitle,
    generating: update.generating,
    unread: sessionHasUnread(previous, update),
    assistantCount: update.assistantCount,
  }
}

function sameActiveSession(before: ActiveChatSession, after: ActiveChatSession): boolean {
  return (
    before.sessionKey === after.sessionKey &&
    before.threadId === after.threadId &&
    before.fallbackTitle === after.fallbackTitle &&
    before.generating === after.generating &&
    before.unread === after.unread &&
    before.assistantCount === after.assistantCount
  )
}

const activeSessionStore = createStore<
  ActiveChatSession,
  { sync: (update: ActiveChatSessionUpdate) => void; reset: () => void }
>(
  EMPTY_ACTIVE_SESSION,
  (read, publish) => ({
    sync: (update) => publish(nextActiveChatSession(read(), update)),
    reset: () => publish(EMPTY_ACTIVE_SESSION),
  }),
  sameActiveSession,
)

export function firstPromptTitle(messages: AgentUIMessage[]): string | undefined {
  const firstUser = messages.find((message) => message.role === 'user')
  if (!firstUser) return undefined
  const text = firstUser.parts
    .filter((part): part is { type: 'text'; text: string } => part.type === 'text')
    .map((part) => part.text)
    .join('')
    .trim()
    .replaceAll(/\s+/g, ' ')
  return text || undefined
}

let onScreen: HeldChat | undefined

export function threadOf(messages: AgentUIMessage[]) {
  const answered = messages.find((message) => message.metadata?.threadId !== undefined)
  return answered?.metadata?.threadId
}

export const isAnswering = (status: ChatStatus) => status === 'submitted' || status === 'streaming'

function readSession(): SessionOnScreen {
  if (!onScreen || sessionKey(store.getSnapshot().selection) !== onScreen.key) return { kind: 'none' }
  const { messages, status } = onScreen.chat
  return {
    kind: 'open',
    empty: messages.length === 0,
    answering: isAnswering(status),
    thread: threadOf(messages),
  }
}

type WithoutReading<Event> = Event extends { session: unknown } ? Omit<Event, 'session'> : Event

export type ChatReport = WithoutReading<ChatThreadsEvent>

function withSession(report: ChatReport, session: SessionOnScreen): ChatThreadsEvent {
  switch (report.type) {
    case 'asked':
    case 'prefill-started':
    case 'new-chat-pressed':
    case 'thread-picked':
    case 'thread-deleted':
    case 'session-opened':
    case 'composer-rendered':
      return { ...report, session }
    case 'focus-requested':
    case 'draft-typed':
    case 'message-sent':
    case 'panel-closed':
      return report
  }
}

export function reportToChat(report: ChatReport) {
  store.dispatch(withSession(report, readSession()))
}

export function requestNewChat() {
  reportToChat({ type: 'new-chat-pressed' })
  reportToChat({ type: 'focus-requested' })
}

export function chatSurfaceOf(shown: boolean, isPage: boolean, floating: boolean): ChatSurface {
  if (!shown) return 'hidden'
  if (isPage) return 'page'
  return floating ? 'floating' : 'docked'
}

export function useChatThreads<Slice>(select: (state: ChatThreadsState) => Slice) {
  return useSelector(store, select)
}

export function useActiveChatSession() {
  return useStore(activeSessionStore)
}

function openSession(key: string, chat: SessionChat, handlers: () => ChatThreadsHandlers) {
  onScreen = { key, chat }
  const unmount = store.mount(handlers)
  reportToChat({ type: 'session-opened' })
  return () => {
    unmount()
    if (onScreen?.chat === chat) {
      onScreen = undefined
      activeSessionStore.reset()
    }
    if (isAnswering(chat.status)) void chat.stop()
  }
}

export interface OpenSessionDetails {
  threadId: string | undefined
  fallbackTitle: string | undefined
  generating: boolean
  assistantCount: number
}

export function useOpenSession(
  key: string,
  chat: SessionChat,
  surface: ChatSurface,
  handlers: ChatThreadsHandlers,
  session?: OpenSessionDetails,
) {
  const latest = useRef(handlers)
  useInsertionEffect(() => {
    latest.current = handlers
  })
  const focusWaiting = useChatThreads(focusWaits)
  const shown = surface !== 'hidden'
  const threadId = session?.threadId
  const fallbackTitle = session?.fallbackTitle
  const generating = session?.generating ?? false
  const assistantCount = session?.assistantCount ?? 0
  const previousSurface = useRef<ChatSurface>('hidden')
  useLayoutEffect(() => openSession(key, chat, () => latest.current), [key, chat])
  useLayoutEffect(() => {
    const previous = previousSurface.current
    previousSurface.current = surface
    if (surface !== 'hidden' && surface !== previous) {
      reportToChat({ type: 'focus-requested' })
    }
    activeSessionStore.sync({
      sessionKey: key,
      threadId,
      fallbackTitle,
      generating,
      assistantCount,
      shown,
    })
    reportToChat({ type: 'composer-rendered', shown })
  }, [key, surface, shown, focusWaiting, threadId, fallbackTitle, generating, assistantCount])
}
