import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import {
  chatThreadsReducer,
  initialChatThreads,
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

function makeChatCommands(
  sessionArb: fc.Arbitrary<SessionOnScreen>,
): fc.Arbitrary<fc.Command<object, ChatReal>>[] {
  const dispatch = (real: ChatReal, event: ChatThreadsEvent) => {
    const prev = deepFreeze(structuredClone(real.state))
    const stepEffects: ChatThreadsEffect[] = []
    const next = chatThreadsReducer(prev, event, (effect) => stepEffects.push(effect))
    real.state = next
    real.effects.push(...stepEffects)

    if (next.selection.kind === 'new') {
      expect(Number.isInteger(next.selection.n) && next.selection.n >= 0).toBe(true)
    }
    expect(typeof next.draft).toBe('string')
    expect(Array.isArray(next.waiting.prompts)).toBe(true)

    const hasSend = stepEffects.some((effect) => effect.type === 'send')
    const hasToast = stepEffects.some((effect) => effect.type === 'show-toast')
    expect(hasSend && hasToast).toBe(false)

    if (
      (event.type === 'asked' || event.type === 'prefill-started') &&
      event.session.kind === 'open' &&
      event.session.answering
    ) {
      expect(next).toBe(prev)
      expect(stepEffects).toEqual([{ type: 'show-toast', toast: STILL_ANSWERING }])
    }
    if (event.type === 'panel-closed') expect(next).toBe(initialChatThreads)
    if (event.type === 'message-sent') expect(next.draft).toBe('')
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
        const { next } = dispatch(r, { type: 'session-opened', session })
        if (session.kind === 'open') expect(next.waiting.prompts).toHaveLength(0)
      },
      toString: () => 'session-opened()',
    })),
    fc.record({ shown: fc.boolean(), session: sessionArb }).map(({ shown, session }) => ({
      check: () => true,
      run: (_m: object, r: ChatReal) => {
        const { next } = dispatch(r, { type: 'composer-rendered', shown, session })
        if (session.kind === 'open' && shown) expect(next.waiting.focus).toBe(false)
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
  test('stateful command sequences preserve immutability and thread state invariants', () => {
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
