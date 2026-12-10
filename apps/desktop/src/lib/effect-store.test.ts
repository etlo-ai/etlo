import { expect, test } from 'bun:test'
import { createEffectStore, type EffectHandlers, type EffectReducer, type Exec } from '~/lib/effect-store'
import { reducerTester } from '~/lib/reducer-tester'

interface Counter {
  count: number
  other: number
}

type CounterEvent =
  | { type: 'pressed'; times: number }
  | { type: 'other-pressed' }
  | { type: 'nothing-happened' }

type CounterEffect =
  | { type: 'save'; count: number }
  | { type: 'report'; count: number }
  | { type: 'listen'; count: number }

type CounterHandlers = EffectHandlers<Counter, CounterEvent, CounterEffect>

function counterReducer(state: Counter, event: CounterEvent, exec: Exec<CounterEffect>): Counter {
  switch (event.type) {
    case 'pressed': {
      const count = state.count + event.times
      exec({ type: 'save', count })
      exec({ type: 'report', count })
      return { ...state, count }
    }
    case 'other-pressed':
      return { ...state, other: state.other + 1 }
    case 'nothing-happened':
      exec({ type: 'report', count: state.count })
      return state
  }
}

function listeningReducer(state: Counter, event: CounterEvent, exec: Exec<CounterEffect>): Counter {
  if (event.type !== 'pressed') return state
  exec({ type: 'listen', count: state.count + 1 })
  return { ...state, count: state.count + 1 }
}

const start: Counter = { count: 0, other: 0 }

function recording(overrides: Partial<CounterHandlers> = {}) {
  const log: string[] = []
  const handlers: CounterHandlers = {
    save: (state, effect) => {
      log.push(`save ${effect.count} with ${state.count}`)
    },
    report: (_state, effect) => {
      log.push(`report ${effect.count}`)
    },
    listen: (state, effect) => {
      log.push(`listen ${effect.count} with ${state.count}`)
      return () => void log.push(`stop ${effect.count}`)
    },
    ...overrides,
  }
  return { log, handlers }
}

function mountedStore(
  handlers: CounterHandlers,
  reducer: EffectReducer<Counter, CounterEvent, CounterEffect> = counterReducer,
) {
  const store = createEffectStore(reducer, () => start)
  const unmount = store.mount(() => handlers)
  return { store, unmount }
}

test('exec runs nothing: the effects start once the reducer has returned and the new state is published', () => {
  const log: string[] = []
  function loggingReducer(state: Counter, event: CounterEvent, exec: Exec<CounterEffect>) {
    const next = counterReducer(state, event, exec)
    log.push('reducer done')
    return next
  }
  const store = createEffectStore(loggingReducer, () => start)
  store.subscribe(() => log.push('listener heard'))
  store.mount(() => ({
    save: (state, effect) => {
      log.push(`save ${effect.count}, state ${state.count}, published ${store.getSnapshot().count}`)
    },
    report: () => undefined,
    listen: () => undefined,
  }))

  store.dispatch({ type: 'pressed', times: 1 })

  expect(log).toEqual(['reducer done', 'listener heard', 'save 1, state 1, published 1'])
})

test("effects start in the order the reducer declared them, each handed its own event's state, one event's batch at a time", () => {
  const { log, handlers } = recording()
  const { store } = mountedStore(handlers)

  store.dispatch({ type: 'pressed', times: 1 })
  store.dispatch({ type: 'pressed', times: 2 })

  expect(log).toEqual(['save 1 with 1', 'report 1', 'save 3 with 3', 'report 3'])
})

test('a handler is handed dispatch, and the outcome it dispatches is heard by the reducer', () => {
  const { handlers } = recording({
    save: (_state, effect, dispatch) => {
      if (effect.count === 1) dispatch({ type: 'pressed', times: 10 })
    },
  })
  const { store } = mountedStore(handlers)

  store.dispatch({ type: 'pressed', times: 1 })

  expect(store.getSnapshot().count).toBe(11)
})

test("an event a handler dispatches synchronously waits until every effect before it has started, and never runs inside another event's reducer", () => {
  const { log, handlers } = recording()
  let reducing = false
  function reentryCheckingReducer(state: Counter, event: CounterEvent, exec: Exec<CounterEffect>) {
    expect(reducing).toBe(false)
    reducing = true
    const next = counterReducer(state, event, exec)
    log.push(`reduced ${event.type}`)
    reducing = false
    return next
  }
  const { store } = mountedStore(
    {
      ...handlers,
      save: (_state, effect, dispatch) => {
        log.push(`save ${effect.count}`)
        if (effect.count === 1) dispatch({ type: 'other-pressed' })
      },
    },
    reentryCheckingReducer,
  )

  store.dispatch({ type: 'pressed', times: 1 })

  expect(log).toEqual(['reduced pressed', 'save 1', 'report 1', 'reduced other-pressed'])
  expect(store.getSnapshot()).toEqual({ count: 1, other: 1 })
})

test('an event that leaves the state as it was notifies nobody, and the effects it declares still start', () => {
  const { log, handlers } = recording()
  const { store } = mountedStore(handlers)
  let heard = 0
  store.subscribe(() => heard++)

  store.dispatch({ type: 'nothing-happened' })

  expect(heard).toBe(0)
  expect(log).toEqual(['report 0'])
})

test('an effect declared before the surface mounts, by the initial state or an event, starts when it mounts and not before', () => {
  const { log, handlers } = recording()
  const store = createEffectStore(counterReducer, (exec) => {
    exec({ type: 'report', count: 0 })
    return start
  })
  store.dispatch({ type: 'pressed', times: 1 })
  expect(log).toEqual([])

  store.mount(() => handlers)

  expect(log).toEqual(['report 0', 'save 1 with 1', 'report 1'])
})

test('a handler that returns nothing is done once it returns: unmounting and mounting again does not run it again', () => {
  const { log, handlers } = recording()
  const { store, unmount } = mountedStore(handlers)
  store.dispatch({ type: 'pressed', times: 1 })

  unmount()
  store.mount(() => handlers)

  expect(log).toEqual(['save 1 with 1', 'report 1'])
})

test("a handler that returns a cleanup is running: unmount stops it, and the remount starts it again with its effect and its event's state", () => {
  const { log, handlers } = recording()
  const { store, unmount } = mountedStore(handlers, listeningReducer)
  store.dispatch({ type: 'pressed', times: 1 })
  store.dispatch({ type: 'pressed', times: 1 })

  unmount()
  expect(log).toEqual(['listen 1 with 1', 'listen 2 with 2', 'stop 1', 'stop 2'])

  store.mount(() => handlers)
  expect(log.slice(4)).toEqual(['listen 1 with 1', 'listen 2 with 2'])
})

test('an effect declared after the surface has gone is never started, and the state still follows the event', () => {
  const { log, handlers } = recording()
  const { store, unmount } = mountedStore(handlers)
  unmount()

  store.dispatch({ type: 'pressed', times: 1 })

  expect(log).toEqual([])
  expect(store.getSnapshot().count).toBe(1)
})

test('the handlers are looked up as each effect starts, so a handler is the one the store is handed then', () => {
  const log: string[] = []
  let label = 'first'
  const store = createEffectStore(counterReducer, () => start)
  store.mount(() => ({
    save: () => {
      log.push(`save by ${label}`)
    },
    report: () => undefined,
    listen: () => undefined,
  }))

  store.dispatch({ type: 'pressed', times: 1 })
  label = 'second'
  store.dispatch({ type: 'pressed', times: 1 })

  expect(log).toEqual(['save by first', 'save by second'])
})

test('a handler that throws leaves the store hearing the next event, and the events queued behind the throw are dropped', () => {
  const { log, handlers } = recording({
    save: (_state, effect, dispatch) => {
      dispatch({ type: 'other-pressed' })
      if (effect.count === 1) throw new Error('the save failed')
    },
  })
  const { store } = mountedStore(handlers)

  expect(() => store.dispatch({ type: 'pressed', times: 1 })).toThrow('the save failed')
  store.dispatch({ type: 'pressed', times: 2 })

  expect(store.getSnapshot()).toEqual({ count: 3, other: 1 })
  expect(log).toEqual(['report 3'])
})

test('the tester gives back the state after a sequence of events and every effect they declared, in order', () => {
  const tester = reducerTester(counterReducer, start).send(
    { type: 'pressed', times: 1 },
    { type: 'other-pressed' },
  )
  tester.send({ type: 'nothing-happened' })

  expect(tester.state()).toEqual({ count: 1, other: 1 })
  expect(tester.effects()).toEqual([
    { type: 'save', count: 1 },
    { type: 'report', count: 1 },
    { type: 'report', count: 1 },
  ])
})

test('createEffectStore with static handlers runs initial and dispatched effects immediately and stops them on dispose', () => {
  const { log, handlers } = recording()
  const store = createEffectStore(
    listeningReducer,
    (exec) => {
      exec({ type: 'listen', count: 0 })
      return start
    },
    handlers,
  )

  expect(log).toEqual(['listen 0 with 0'])
  store.dispatch({ type: 'pressed', times: 1 })
  expect(log).toEqual(['listen 0 with 0', 'listen 1 with 1'])

  store.dispose()
  expect(log).toEqual(['listen 0 with 0', 'listen 1 with 1', 'stop 0', 'stop 1'])
})
