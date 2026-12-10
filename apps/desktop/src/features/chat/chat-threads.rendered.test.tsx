import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, expect, test } from 'bun:test'
import { act, StrictMode, useState } from 'react'
import { Chat } from '@ai-sdk/react'
import { isTextUIPart, type ChatTransport } from 'ai'
import {
  EMPTY_ACTIVE_SESSION,
  nextActiveChatSession,
  reportToChat,
  useChatThreads,
  useOpenSession,
  type ChatSurface,
} from '~/features/chat/chat-threads'
import { selectionOf, sessionKey } from '~/features/chat/chat-threads-reducer'
import type { AgentUIMessage } from '~/lib/engine'

const { ReadableStream, TransformStream, WritableStream } = globalThis
GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, ReadableStream, TransformStream, WritableStream })
const { createRoot } = await import('react-dom/client')

afterAll(() => GlobalRegistrator.unregister())

interface Sent {
  session: string
  text: string
  signal: AbortSignal
  finish: () => void
}

let sent: Sent[] = []
let toasts: string[] = []
let heard: (() => void) | undefined

const sentSoFar = () => sent.map(({ session, text }) => `${session}: ${text}`)

function lastText(messages: AgentUIMessage[]) {
  return (messages.at(-1)?.parts ?? [])
    .filter(isTextUIPart)
    .map((part) => part.text)
    .join('')
}

function answeringUntilStopped(session: string): ChatTransport<AgentUIMessage> {
  return {
    sendMessages: async ({ messages, abortSignal }) => {
      if (!abortSignal) throw new Error('The chat sent no abort signal.')
      const { promise: finished, resolve: finish } = Promise.withResolvers<void>()
      sent.push({ session, text: lastText(messages), signal: abortSignal, finish })
      heard?.()
      return new ReadableStream({
        start: (controller) => {
          abortSignal.addEventListener('abort', () => controller.error(abortSignal.reason))
          void finished.then(() => controller.close())
        },
      })
    },
    reconnectToStream: async () => null,
  }
}

function failingAtOnce(): ChatTransport<AgentUIMessage> {
  return {
    sendMessages: async () => {
      heard?.()
      throw new Error('The engine is not running.')
    },
    reconnectToStream: async () => null,
  }
}

function untilSent(count: number) {
  return act(async () => {
    while (sent.length < count) await new Promise<void>((resolve) => (heard = resolve))
  })
}

const settled = () => act(async () => {})

function Session({
  id,
  fails,
  surface = 'page',
  onFocus,
}: {
  id: string
  fails: boolean
  surface?: ChatSurface
  onFocus?: () => void
}) {
  const [chat] = useState(
    () => new Chat<AgentUIMessage>({ transport: fails ? failingAtOnce() : answeringUntilStopped(id) }),
  )
  useOpenSession(id, chat, surface, {
    send: (_state, { text }) => {
      void chat.sendMessage({ text })
    },
    'focus-composer': () => {
      onFocus?.()
    },
    'show-toast': (_state, { toast }) => {
      toasts.push(toast.title)
    },
    'stop-answer': () => {
      void chat.stop()
    },
  })
  return null
}

function Panel({ chatShown, fails }: { chatShown: boolean; fails: boolean }) {
  const key = sessionKey(useChatThreads(selectionOf))
  return (
    <>
      <p>{key}</p>
      {chatShown && <Session key={key} id={key} fails={fails} />}
    </>
  )
}

const roots: { unmount: () => void }[] = []

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
  act(() => reportToChat({ type: 'panel-closed' }))
  sent = []
  toasts = []
})

function panel({ chatShown = true, fails = false } = {}) {
  const element = document.createElement('div')
  const root = createRoot(element)
  roots.push(root)
  const render = (shown: boolean) =>
    act(() =>
      root.render(
        <StrictMode>
          <Panel chatShown={shown} fails={fails} />
        </StrictMode>,
      ),
    )
  render(chatShown)
  return { render, selected: () => element.textContent }
}

test('under StrictMode, a prompt for a new chat waits until the current answer finishes, refusing while answering, then sends once in the new chat', async () => {
  const shown = panel()
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await untilSent(1)
  act(() => reportToChat({ type: 'asked', text: 'Fix the Stripe sync', fresh: true }))
  expect(toasts).toEqual(['The agent is still answering'])
  expect(shown.selected()).toBe('new-0')
  expect(sent[0]?.signal.aborted).toBe(false)

  await act(async () => sent[0]?.finish())
  await settled()
  act(() => reportToChat({ type: 'asked', text: 'Fix the Stripe sync', fresh: true }))
  await untilSent(2)
  await settled()

  expect(shown.selected()).toBe('new-1')
  expect(sentSoFar()).toEqual(['new-0: Why did churn rise?', 'new-1: Fix the Stripe sync'])
  expect(sent.map(({ signal }) => signal.aborted)).toEqual([false, false])
})

test('a prompt asked while no session is on screen is sent once a session opens, and only once', async () => {
  const shown = panel({ chatShown: false })
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await settled()
  expect(sentSoFar()).toEqual([])

  shown.render(true)
  await untilSent(1)
  shown.render(false)
  shown.render(true)
  await settled()
  expect(sentSoFar()).toEqual(['new-1: Why did churn rise?'])
})

test('the session on screen is read when a request arrives: New chat while it answers says so and stays', async () => {
  const shown = panel()
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await untilSent(1)
  act(() => reportToChat({ type: 'new-chat-pressed' }))
  expect(toasts).toEqual(['The agent is still answering'])
  expect(shown.selected()).toBe('new-0')
  expect(sent[0]?.signal.aborted).toBe(false)
})

test('an external ask while answering is refused with the same toast and never starts a second concurrent request', async () => {
  const shown = panel()
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await untilSent(1)
  act(() => reportToChat({ type: 'asked', text: 'Show it as a line', fresh: false }))
  await settled()
  expect(toasts).toEqual(['The agent is still answering'])
  expect(shown.selected()).toBe('new-0')
  expect(sentSoFar()).toEqual(['new-0: Why did churn rise?'])
  expect(sent[0]?.signal.aborted).toBe(false)
})

test('a chat whose message failed at once is no longer empty, so New chat leaves it', async () => {
  const shown = panel({ fails: true })
  act(() => reportToChat({ type: 'new-chat-pressed' }))
  expect(shown.selected()).toBe('new-0')
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await act(async () => {
    await new Promise<void>((resolve) => (heard = resolve))
  })
  await settled()
  act(() => reportToChat({ type: 'new-chat-pressed' }))
  expect(toasts).toEqual([])
  expect(shown.selected()).toBe('new-1')
})

test("the agent's setup taking the chat's place stops its answer, and the chat that comes back is handed nothing", async () => {
  const shown = panel()
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await untilSent(1)
  shown.render(false)
  expect(sent[0]?.signal.aborted).toBe(true)
  expect(shown.selected()).toBe('new-0')
  shown.render(true)
  await settled()
  expect(sentSoFar()).toEqual(['new-0: Why did churn rise?'])
})

test('closing the panel stops the answer of the chat on screen', async () => {
  const root = createRoot(document.createElement('div'))
  act(() =>
    root.render(
      <StrictMode>
        <Panel chatShown fails={false} />
      </StrictMode>,
    ),
  )
  act(() => reportToChat({ type: 'asked', text: 'Why did churn rise?', fresh: false }))
  await untilSent(1)
  act(() => root.unmount())
  expect(sent[0]?.signal.aborted).toBe(true)
})

test('nextActiveChatSession tracks generating and unread only when replies arrive while hidden', () => {
  const startedOpen = nextActiveChatSession(EMPTY_ACTIVE_SESSION, {
    sessionKey: 'new-0',
    threadId: 't1',
    fallbackTitle: 'Revenue question',
    generating: true,
    assistantCount: 0,
    shown: true,
  })
  expect(startedOpen.generating).toBe(true)
  expect(startedOpen.unread).toBe(false)

  const finishedOpen = nextActiveChatSession(startedOpen, {
    sessionKey: 'new-0',
    threadId: 't1',
    fallbackTitle: 'Revenue question',
    generating: false,
    assistantCount: 1,
    shown: true,
  })
  expect(finishedOpen.unread).toBe(false)

  const minimizedRead = nextActiveChatSession(finishedOpen, {
    sessionKey: 'new-0',
    threadId: 't1',
    fallbackTitle: 'Revenue question',
    generating: false,
    assistantCount: 1,
    shown: false,
  })
  expect(minimizedRead.generating).toBe(false)
  expect(minimizedRead.unread).toBe(false)

  const minimizedGenerating = nextActiveChatSession(startedOpen, {
    sessionKey: 'new-0',
    threadId: 't1',
    fallbackTitle: 'Revenue question',
    generating: true,
    assistantCount: 0,
    shown: false,
  })
  expect(minimizedGenerating.generating).toBe(true)
  expect(minimizedGenerating.unread).toBe(false)

  const finishedHidden = nextActiveChatSession(minimizedGenerating, {
    sessionKey: 'new-0',
    threadId: 't1',
    fallbackTitle: 'Revenue question',
    generating: false,
    assistantCount: 1,
    shown: false,
  })
  expect(finishedHidden.generating).toBe(false)
  expect(finishedHidden.unread).toBe(true)

  const reopened = nextActiveChatSession(finishedHidden, {
    sessionKey: 'new-0',
    threadId: 't1',
    fallbackTitle: 'Revenue question',
    generating: false,
    assistantCount: 1,
    shown: true,
  })
  expect(reopened.unread).toBe(false)

  const switchedThread = nextActiveChatSession(finishedHidden, {
    sessionKey: 'thread-t2',
    threadId: 't2',
    fallbackTitle: undefined,
    generating: false,
    assistantCount: 4,
    shown: false,
  })
  expect(switchedThread.unread).toBe(false)
})

test('useOpenSession focuses the composer when entering a visible chat surface and not on unrelated renders', () => {
  let focuses = 0
  const root = createRoot(document.createElement('div'))
  roots.push(root)
  const render = (surface: ChatSurface) =>
    act(() =>
      root.render(
        <StrictMode>
          <Session id="new-0" fails={false} surface={surface} onFocus={() => (focuses += 1)} />
        </StrictMode>,
      ),
    )

  render('hidden')
  expect(focuses).toBe(0)

  render('floating')
  expect(focuses).toBe(1)

  render('floating')
  expect(focuses).toBe(1)

  render('page')
  expect(focuses).toBe(2)

  render('hidden')
  expect(focuses).toBe(2)
})
