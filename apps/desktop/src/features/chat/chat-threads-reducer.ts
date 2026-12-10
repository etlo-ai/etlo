import type { ClickedPoint } from '~/features/explore/ask-why'
import type { EditorAgentRequest } from '~/features/shell/editor-request-store'
import type { Exec } from '~/lib/effect-store'

export type AskedAbout =
  | { kind: 'point'; point: ClickedPoint }
  | { kind: 'editor'; request: EditorAgentRequest }

interface Prompt {
  text: string
  about?: AskedAbout
}

function promptOf(text: string, about: AskedAbout | undefined): Prompt {
  return about ? { text, about } : { text }
}

type Selection = { kind: 'new'; n: number } | { kind: 'thread'; id: string }

export interface SessionReading {
  empty: boolean
  answering: boolean
  thread: string | undefined
}

export type SessionOnScreen = { kind: 'none' } | ({ kind: 'open' } & SessionReading)

interface Waiting {
  prompts: Prompt[]
  focus: boolean
}

export interface ChatThreadsState {
  selection: Selection
  draft: string
  waiting: Waiting
}

export interface ChatToast {
  title: string
  description: string
}

export type ChatThreadsEffect =
  | ({ type: 'send' } & Prompt)
  | { type: 'focus-composer' }
  | { type: 'show-toast'; toast: ChatToast }
  | { type: 'stop-answer' }

interface ExternalRequest {
  text: string
  fresh: boolean
  session: SessionOnScreen
}

export type ChatThreadsEvent =
  | ({ type: 'asked'; about?: AskedAbout } & ExternalRequest)
  | ({ type: 'prefill-started' } & ExternalRequest)
  | { type: 'new-chat-pressed'; session: SessionOnScreen }
  | { type: 'thread-picked'; id: string; session: SessionOnScreen }
  | { type: 'thread-deleted'; id: string; session: SessionOnScreen }
  | { type: 'session-opened'; session: SessionOnScreen }
  | { type: 'composer-rendered'; shown: boolean; session: SessionOnScreen }
  | { type: 'focus-requested' }
  | { type: 'draft-typed'; text: string }
  | { type: 'message-sent' }
  | { type: 'panel-closed' }

const nothingWaits: Waiting = { prompts: [], focus: false }

export const initialChatThreads: ChatThreadsState = {
  selection: { kind: 'new', n: 0 },
  draft: '',
  waiting: nothingWaits,
}

export const STILL_ANSWERING: ChatToast = {
  title: 'The agent is still answering',
  description: 'Stop the reply or let it finish, then start a new chat.',
}

export const sessionKey = (selection: Selection) =>
  selection.kind === 'new' ? `new-${selection.n}` : `thread-${selection.id}`

export const selectionOf = (state: ChatThreadsState) => state.selection

export const draftOf = (state: ChatThreadsState) => state.draft

export const focusWaits = (state: ChatThreadsState) => state.waiting.focus

interface Leaving {
  session: SessionOnScreen
  exec: Exec<ChatThreadsEffect>
}

function movedTo(
  state: ChatThreadsState,
  selection: Selection,
  { session, exec }: Leaving,
): ChatThreadsState {
  if (session.kind === 'open') exec({ type: 'stop-answer' })
  return { ...state, selection, draft: state.waiting.focus ? state.draft : '' }
}

function movedToFreshChat(state: ChatThreadsState, leaving: Leaving): ChatThreadsState {
  const { selection } = state
  return movedTo(state, { kind: 'new', n: selection.kind === 'new' ? selection.n + 1 : 0 }, leaving)
}

const leavesForNewChat = (request: ExternalRequest) =>
  request.fresh && (request.session.kind === 'none' || !request.session.empty)

function withPrompt(state: ChatThreadsState, prompt: Prompt): ChatThreadsState {
  return { ...state, waiting: { ...state.waiting, prompts: [...state.waiting.prompts, prompt] } }
}

function withPrefill(
  state: ChatThreadsState,
  request: ExternalRequest,
  exec: Exec<ChatThreadsEffect>,
): ChatThreadsState {
  const started = leavesForNewChat(request)
    ? movedToFreshChat(state, { session: request.session, exec })
    : state
  return { ...started, draft: request.text, waiting: { ...started.waiting, focus: true } }
}

function promptsSent(state: ChatThreadsState, exec: Exec<ChatThreadsEffect>): ChatThreadsState {
  const { prompts } = state.waiting
  if (prompts.length === 0) return state
  for (const prompt of prompts) exec({ type: 'send', ...prompt })
  return { ...state, waiting: { ...state.waiting, prompts: [] } }
}

function focusTaken(state: ChatThreadsState, exec: Exec<ChatThreadsEffect>): ChatThreadsState {
  if (!state.waiting.focus) return state
  exec({ type: 'focus-composer' })
  return { ...state, waiting: { ...state.waiting, focus: false } }
}

function threadOnScreen(state: ChatThreadsState, session: SessionOnScreen) {
  if (state.selection.kind === 'thread') return state.selection.id
  return session.kind === 'open' ? session.thread : undefined
}

const isSessionAnswering = (session: SessionOnScreen) => session.kind === 'open' && session.answering

export function chatThreadsReducer(
  state: ChatThreadsState,
  event: ChatThreadsEvent,
  exec: Exec<ChatThreadsEffect>,
): ChatThreadsState {
  switch (event.type) {
    case 'asked':
      if (isSessionAnswering(event.session)) {
        exec({ type: 'show-toast', toast: STILL_ANSWERING })
        return state
      }
      if (event.session.kind === 'none' || leavesForNewChat(event)) {
        const fresh = movedToFreshChat(state, { session: event.session, exec })
        return withPrompt(fresh, promptOf(event.text, event.about))
      }
      exec({ type: 'send', ...promptOf(event.text, event.about) })
      return state
    case 'prefill-started':
      if (isSessionAnswering(event.session)) {
        exec({ type: 'show-toast', toast: STILL_ANSWERING })
        return state
      }
      return withPrefill(state, event, exec)
    case 'new-chat-pressed':
      if (event.session.kind === 'none') return movedToFreshChat(state, { session: event.session, exec })
      if (event.session.empty) return state
      if (event.session.answering) {
        exec({ type: 'show-toast', toast: STILL_ANSWERING })
        return state
      }
      return movedToFreshChat(state, { session: event.session, exec })
    case 'thread-picked':
      return movedTo(state, { kind: 'thread', id: event.id }, { session: event.session, exec })
    case 'thread-deleted':
      return threadOnScreen(state, event.session) === event.id
        ? movedToFreshChat(state, { session: event.session, exec })
        : state
    case 'session-opened':
      return event.session.kind === 'open' ? promptsSent(state, exec) : state
    case 'composer-rendered':
      return event.session.kind === 'open' && event.shown ? focusTaken(state, exec) : state
    case 'focus-requested':
      return state.waiting.focus ? state : { ...state, waiting: { ...state.waiting, focus: true } }
    case 'draft-typed':
      return { ...state, draft: event.text }
    case 'message-sent':
      return { ...state, draft: '' }
    case 'panel-closed':
      return initialChatThreads
  }
}
