import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import {
  chatThreadsReducer,
  initialChatThreads,
  sessionKey,
  STILL_ANSWERING,
  type ChatThreadsEffect,
  type ChatThreadsEvent,
  type ChatThreadsState,
  type SessionOnScreen,
} from './chat-threads-reducer.ts'

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj
  Object.freeze(obj)
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    deepFreeze((obj as Record<string, unknown>)[key])
  }
  return obj
}

const arbThreadId = fc.constantFrom('t-1', 't-2', 't-3', '')

const arbRealisticSession: fc.Arbitrary<SessionOnScreen> = fc.oneof(
  fc.constant<SessionOnScreen>({ kind: 'none' }),
  fc.record({
    kind: fc.constant<'open'>('open'),
    empty: fc.constant(true),
    answering: fc.constant(false),
    thread: fc.constant(undefined),
  }),
  fc.record({
    kind: fc.constant<'open'>('open'),
    empty: fc.constant(false),
    answering: fc.boolean(),
    thread: fc.option(arbThreadId, { nil: undefined }),
  }),
)

interface ChatReal {
  state: ChatThreadsState
  effects: ChatThreadsEffect[]
}

function expectedFreshSelection(prev: ChatThreadsState): ChatThreadsState['selection'] {
  return { kind: 'new', n: prev.selection.kind === 'new' ? prev.selection.n + 1 : 0 }
}

function assertStepPostconditions(
  prev: ChatThreadsState,
  event: ChatThreadsEvent,
  next: ChatThreadsState,
  effects: ChatThreadsEffect[],
) {
  expect(sessionKey(next.selection)).toBe(
    next.selection.kind === 'new' ? `new-${next.selection.n}` : `thread-${next.selection.id}`,
  )
  const hasSend = effects.some((effect) => effect.type === 'send')
  const hasToast = effects.some((effect) => effect.type === 'show-toast')
  expect(hasSend && hasToast).toBe(false)

  switch (event.type) {
    case 'asked': {
      if (event.session.kind === 'open' && event.session.answering) {
        expect(next).toBe(prev)
        expect(effects).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])
        return
      }
      const needsFresh = event.session.kind === 'none' || (event.fresh && !event.session.empty)
      if (needsFresh) {
        expect(next.selection).toEqual(expectedFreshSelection(prev))
        expect(next.waiting.prompts).toHaveLength(prev.waiting.prompts.length + 1)
        expect(next.waiting.prompts.at(-1)?.text).toBe(event.text)
        expect(effects).toEqual(event.session.kind === 'open' ? [{ type: 'stop-answer' }] : [])
        expect(next.draft).toBe(prev.waiting.focus ? prev.draft : '')
      } else {
        expect(next).toBe(prev)
        expect(effects).toEqual([{ type: 'send', text: event.text }])
      }
      return
    }
    case 'prefill-started': {
      if (event.session.kind === 'open' && event.session.answering) {
        expect(next).toBe(prev)
        expect(effects).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])
        return
      }
      const leaves = event.fresh && (event.session.kind === 'none' || !event.session.empty)
      expect(next.draft).toBe(event.text)
      expect(next.waiting.focus).toBe(true)
      expect(next.selection).toEqual(leaves ? expectedFreshSelection(prev) : prev.selection)
      expect(effects).toEqual(leaves && event.session.kind === 'open' ? [{ type: 'stop-answer' }] : [])
      return
    }
    case 'new-chat-pressed': {
      if (event.session.kind === 'none') {
        expect(next.selection).toEqual(expectedFreshSelection(prev))
        expect(effects).toEqual([])
      } else if (event.session.empty) {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      } else if (event.session.answering) {
        expect(next).toBe(prev)
        expect(effects).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])
      } else {
        expect(next.selection).toEqual(expectedFreshSelection(prev))
        expect(effects).toEqual([{ type: 'stop-answer' }])
      }
      return
    }
    case 'thread-picked': {
      expect(next.selection).toEqual({ kind: 'thread', id: event.id })
      expect(next.draft).toBe(prev.waiting.focus ? prev.draft : '')
      expect(effects).toEqual(event.session.kind === 'open' ? [{ type: 'stop-answer' }] : [])
      return
    }
    case 'thread-deleted': {
      const shown =
        prev.selection.kind === 'thread'
          ? prev.selection.id
          : event.session.kind === 'open'
            ? event.session.thread
            : undefined
      if (shown === event.id) {
        expect(next.selection).toEqual(expectedFreshSelection(prev))
        expect(effects).toEqual(event.session.kind === 'open' ? [{ type: 'stop-answer' }] : [])
      } else {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      }
      return
    }
    case 'session-opened': {
      if (event.session.kind === 'open' && prev.waiting.prompts.length > 0) {
        expect(next.waiting.prompts).toEqual([])
        expect(effects).toEqual(prev.waiting.prompts.map((prompt) => ({ type: 'send' as const, ...prompt })))
      } else {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      }
      return
    }
    case 'composer-rendered': {
      if (event.session.kind === 'open' && event.shown && prev.waiting.focus) {
        expect(next.waiting.focus).toBe(false)
        expect(effects).toEqual([{ type: 'focus-composer' }])
      } else {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      }
      return
    }
    case 'focus-requested':
      expect(next.waiting.focus).toBe(true)
      expect(effects).toEqual([])
      if (prev.waiting.focus) expect(next).toBe(prev)
      return
    case 'draft-typed':
      expect(next.draft).toBe(event.text)
      expect(effects).toEqual([])
      return
    case 'message-sent':
      expect(next.draft).toBe('')
      expect(effects).toEqual([])
      return
    case 'panel-closed':
      expect(next).toBe(initialChatThreads)
      expect(effects).toEqual([])
      return
  }
}

function makeChatCommands(
  sessionArb: fc.Arbitrary<SessionOnScreen>,
): fc.Arbitrary<fc.Command<object, ChatReal>>[] {
  const dispatch = (real: ChatReal, event: ChatThreadsEvent) => {
    const prev = deepFreeze(structuredClone(real.state))
    const stepEffects: ChatThreadsEffect[] = []
    const next = chatThreadsReducer(prev, event, (effect) => stepEffects.push(effect))
    real.state = next
    real.effects.push(...stepEffects)
    assertStepPostconditions(prev, event, next, stepEffects)
    return { next, stepEffects }
  }

  return [
    fc
      .record({
        text: fc.constantFrom('Why churn?', 'Build connector', 'Hi', ''),
        fresh: fc.boolean(),
        session: sessionArb,
      })
      .map(({ text, fresh, session }) => ({
        check: () => true,
        run: (_m: object, r: ChatReal) => {
          dispatch(r, { type: 'asked', text, fresh, session })
        },
        toString: () => `asked(fresh=${fresh})`,
      })),
    fc
      .record({
        text: fc.constantFrom('Add filter ', 'Explain ', ''),
        fresh: fc.boolean(),
        session: sessionArb,
      })
      .map(({ text, fresh, session }) => ({
        check: () => true,
        run: (_m: object, r: ChatReal) => {
          dispatch(r, { type: 'prefill-started', text, fresh, session })
        },
        toString: () => `prefill-started(fresh=${fresh})`,
      })),
    sessionArb.map((session) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'new-chat-pressed', session })
      },
      toString: () => 'new-chat-pressed()',
    })),
    fc.record({ id: arbThreadId, session: sessionArb }).map(({ id, session }) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'thread-picked', id, session })
      },
      toString: () => `thread-picked(${id})`,
    })),
    fc.record({ id: arbThreadId, session: sessionArb }).map(({ id, session }) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'thread-deleted', id, session })
      },
      toString: () => `thread-deleted(${id})`,
    })),
    sessionArb.map((session) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'session-opened', session })
      },
      toString: () => 'session-opened()',
    })),
    fc.record({ shown: fc.boolean(), session: sessionArb }).map(({ shown, session }) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'composer-rendered', shown, session })
      },
      toString: () => `composer-rendered(${shown})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'focus-requested' })
      },
      toString: () => 'focus-requested()',
    }),
    fc.constantFrom('draft 1', 'note', '').map((text) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'draft-typed', text })
      },
      toString: () => `draft-typed(${text})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'message-sent' })
      },
      toString: () => 'message-sent()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        dispatch(r, { type: 'panel-closed' })
      },
      toString: () => 'panel-closed()',
    }),
  ]
}

describe('chat-threads-reducer stateful PBT', () => {
  test('stateful command sequences preserve immutability and transition postconditions', () => {
    fc.assert(
      fc.property(fc.commands(makeChatCommands(arbRealisticSession), { maxCommands: 30 }), (cmds) => {
        fc.modelRun(() => ({ model: {}, real: { state: initialChatThreads, effects: [] } }), cmds)
      }),
      { numRuns: 200 },
    )
  })

  test.failing('thread-picked does not leak user-typed draft across threads when focus was requested', () => {
    let state = chatThreadsReducer(initialChatThreads, { type: 'focus-requested' }, () => {})
    state = chatThreadsReducer(state, { type: 'draft-typed', text: 'private draft' }, () => {})
    state = chatThreadsReducer(
      state,
      {
        type: 'thread-picked',
        id: 't-1',
        session: { kind: 'open', empty: false, answering: false, thread: undefined },
      },
      () => {},
    )
    expect(state.draft).toBe('')
  })

  test.failing(
    'prompt queued for a fresh chat is not sent into an unrelated thread picked before open',
    () => {
      const effects: ChatThreadsEffect[] = []
      const exec = (effect: ChatThreadsEffect) => void effects.push(effect)
      const withMessages: SessionOnScreen = { kind: 'open', empty: false, answering: false, thread: 't-old' }
      let state = chatThreadsReducer(
        initialChatThreads,
        { type: 'asked', text: 'Start fresh', fresh: true, session: withMessages },
        exec,
      )
      state = chatThreadsReducer(state, { type: 'thread-picked', id: 't-2', session: { kind: 'none' } }, exec)
      effects.length = 0
      chatThreadsReducer(
        state,
        { type: 'session-opened', session: { kind: 'open', empty: false, answering: false, thread: 't-2' } },
        exec,
      )
      expect(effects.some((effect) => effect.type === 'send')).toBe(false)
    },
  )
})
