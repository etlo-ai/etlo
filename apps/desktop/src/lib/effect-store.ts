import { useInsertionEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ReadableStore } from '~/lib/store'

export interface Typed {
  type: string
}

export type Exec<Declared extends Typed> = (effect: Declared) => void

export type EffectReducer<State, Event, Declared extends Typed> = (
  state: State,
  event: Event,
  exec: Exec<Declared>,
) => State

type NonStateless<State> = [State] extends [null | undefined] ? never : State

type Dispatch<Event> = (event: Event) => void

type Stop = () => void

export type EffectHandlers<State, Event, Declared extends Typed> = {
  [Type in Declared['type']]: (
    state: State,
    effect: Extract<Declared, { type: Type }>,
    dispatch: Dispatch<Event>,
  ) => Stop | undefined
}

type Handler<State, Event, Declared extends Typed> = (
  state: State,
  effect: Declared,
  dispatch: Dispatch<Event>,
) => Stop | undefined

export interface EffectStore<State, Event> extends ReadableStore<State> {
  dispatch: Dispatch<Event>
}

interface Declaration<State, Declared extends Typed> {
  effect: Declared
  state: State
}

interface Running<State, Declared extends Typed> extends Declaration<State, Declared> {
  stop: Stop
}

export function createEffectStore<State, Event extends Typed, Declared extends Typed>(
  reducer: EffectReducer<State, Event, Declared>,
  initialState: (exec: Exec<Declared>) => NonStateless<State>,
  staticHandlers?: EffectHandlers<State, Event, Declared>,
) {
  const declaredFirst: Declared[] = []
  let state: State = initialState((effect) => void declaredFirst.push(effect))
  let waiting: Declaration<State, Declared>[] = declaredFirst.map((effect) => ({ effect, state }))
  let running: Running<State, Declared>[] = []
  let runner: { handlers: () => EffectHandlers<State, Event, Declared> } | 'unmounted' = 'unmounted'
  let settling = false
  const queued: Event[] = []
  const listeners = new Set<() => void>()

  function start(
    declaration: Declaration<State, Declared>,
    handlers: EffectHandlers<State, Event, Declared>,
  ) {
    const handler = handlers[declaration.effect.type as Declared['type']] as Handler<State, Event, Declared>
    const stop = handler(declaration.state, declaration.effect, dispatch)
    if (stop) running.push({ ...declaration, stop })
  }

  function publish(event: Event) {
    const declared: Declared[] = []
    const next = reducer(state, event, (effect) => void declared.push(effect))
    if (next !== state) {
      state = next
      for (const listener of listeners) listener()
    }
    const batch = declared.map((effect) => ({ effect, state: next }))
    if (runner === 'unmounted') waiting.push(...batch)
    else for (const declaration of batch) start(declaration, runner.handlers())
  }

  function settle(work: () => void) {
    settling = true
    try {
      work()
      for (let event = queued.shift(); event !== undefined; event = queued.shift()) publish(event)
    } finally {
      settling = false
      queued.length = 0
    }
  }

  function dispatch(event: Event) {
    if (settling) queued.push(event)
    else settle(() => publish(event))
  }

  function unmount() {
    settle(() => {
      runner = 'unmounted'
      const stopped = running
      running = []
      for (const { stop } of stopped) stop()
      waiting = [
        ...stopped.map(({ effect, state: declaredWith }) => ({ effect, state: declaredWith })),
        ...waiting,
      ]
    })
  }

  function mount(handlers: () => EffectHandlers<State, Event, Declared>) {
    settle(() => {
      runner = { handlers }
      const starting = waiting
      waiting = []
      for (const declaration of starting) start(declaration, handlers())
    })
    return unmount
  }

  if (staticHandlers) mount(() => staticHandlers)

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    dispatch,
    mount,
    dispose: unmount,
  }
}

export function useEffectStore<State, Event extends Typed, Declared extends Typed>(
  reducer: EffectReducer<State, Event, Declared>,
  initialState: (exec: Exec<Declared>) => NonStateless<State>,
  handlers: EffectHandlers<State, Event, Declared>,
): EffectStore<State, Event> {
  const latest = useRef(handlers)
  const [store] = useState(() => createEffectStore(reducer, initialState))
  useInsertionEffect(() => {
    latest.current = handlers
  })
  useLayoutEffect(() => store.mount(() => latest.current), [store])
  return store
}

export function useMount(connect: () => (() => void) | undefined | void) {
  const latest = useRef(connect)
  useInsertionEffect(() => {
    latest.current = connect
  })
  useLayoutEffect(() => latest.current(), [])
}

export function useMountWith<Value>(
  value: Value,
  connect: (read: () => Value) => (() => void) | undefined | void,
  active = true,
) {
  const latest = useRef({ value, connect })
  useInsertionEffect(() => {
    latest.current = { value, connect }
  })
  useLayoutEffect(() => {
    if (!active) return
    return latest.current.connect(() => latest.current.value)
  }, [active])
}

export function useLocalStore<Store>(create: () => Store): Store {
  const [store] = useState(create)
  return store
}

export function useStore<State>(store: ReadableStore<State>): State {
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
}

interface Selected<State, Slice> {
  state: State
  select: (state: State) => Slice
  isEqual: (before: Slice, after: Slice) => boolean
  slice: Slice
}

export function useSelector<State, Slice>(
  store: ReadableStore<State>,
  select: (state: State) => Slice,
  isEqual: (before: Slice, after: Slice) => boolean = Object.is,
): Slice {
  const last = useRef<Selected<State, Slice>>(undefined)
  // React: useSyncExternalStore loops on a snapshot that is new on every read, so a slice the selector builds anew is the last one while isEqual holds.
  const read = () => {
    const state = store.getSnapshot()
    const held = last.current
    if (held && held.state === state && held.select === select && held.isEqual === isEqual) return held.slice
    const fresh = select(state)
    const slice = held && isEqual(held.slice, fresh) ? held.slice : fresh
    last.current = { state, select, isEqual, slice }
    return slice
  }
  return useSyncExternalStore(store.subscribe, read, read)
}
