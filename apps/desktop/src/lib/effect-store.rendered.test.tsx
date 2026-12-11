import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, expect, test } from 'bun:test'
import { act, StrictMode, useLayoutEffect } from 'react'
import {
  createEffectStore,
  type EffectReducer,
  type EffectStore,
  type Exec,
  type Typed,
  useEffectStore,
  useLocalStore,
  useMount,
  useMountWith,
  useSelector,
  useStore,
} from '~/lib/effect-store'
import { createStore } from '~/lib/store'

GlobalRegistrator.register()
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

interface Form {
  name: string
  saves: number
  other: number
}

type FormEvent = { type: 'save-pressed' } | { type: 'other-pressed' } | { type: 'name-typed'; name: string }

type FormEffect = { type: 'save'; name: string } | { type: 'listen'; name: string }

function formReducer(state: Form, event: FormEvent, exec: Exec<FormEffect>): Form {
  switch (event.type) {
    case 'save-pressed':
      exec({ type: 'save', name: state.name })
      return { ...state, saves: state.saves + 1 }
    case 'other-pressed':
      return { ...state, other: state.other + 1 }
    case 'name-typed':
      return { ...state, name: event.name }
  }
}

function startedWithSaveAndListen(exec: Exec<FormEffect>): Form {
  exec({ type: 'save', name: 'first' })
  exec({ type: 'listen', name: 'first' })
  return { name: 'first', saves: 0, other: 0 }
}

interface SurfaceProps {
  label: string
  log: string[]
  reducer?: EffectReducer<Form, FormEvent, FormEffect>
  initialState?: (exec: Exec<FormEffect>) => Form
  onStore: (store: EffectStore<Form, FormEvent>) => void
}

function Surface({
  label,
  log,
  reducer = formReducer,
  initialState = startedWithSaveAndListen,
  onStore,
}: SurfaceProps) {
  const store = useEffectStore(reducer, initialState, {
    save: (_state, effect) => {
      log.push(`save ${effect.name} by ${label}`)
    },
    listen: (_state, effect) => {
      log.push(`listen ${effect.name}`)
      return () => void log.push(`stop listening ${effect.name}`)
    },
  })
  onStore(store)
  const name = useSelector(store, (state) => state.name)
  useLayoutEffect(() => {
    log.push(`committed ${name}`)
  })
  return <p>{name}</p>
}

const roots: { unmount: () => void }[] = []
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount())
})

function rendered(props: Omit<SurfaceProps, 'onStore'>) {
  let shown: EffectStore<Form, FormEvent> | undefined
  const root = createRoot(document.createElement('div'))
  roots.push(root)
  const render = (next: Omit<SurfaceProps, 'onStore'>) =>
    act(() =>
      root.render(
        <StrictMode>
          <Surface
            {...next}
            onStore={(store) => {
              shown = store
            }}
          />
        </StrictMode>,
      ),
    )
  render(props)
  const store = () => {
    if (!shown) throw new Error('The surface never rendered.')
    return shown
  }
  return { store, render, unmount: () => act(() => root.unmount()) }
}

test("under StrictMode, an effect with no cleanup that the initial state declares runs once, and one with a cleanup is stopped and started again by StrictMode's remount", () => {
  const log: string[] = []
  const initialState = (exec: Exec<FormEffect>) => {
    log.push('initial state')
    return startedWithSaveAndListen(exec)
  }
  rendered({ label: 'a', log, initialState })

  expect(log.filter((line) => !line.startsWith('committed'))).toEqual([
    'initial state',
    'initial state',
    'save first by a',
    'listen first',
    'stop listening first',
    'listen first',
  ])
})

test("after StrictMode's double mount, an effect with no cleanup that an event declares runs once", () => {
  const log: string[] = []
  const surface = rendered({ label: 'a', log })
  log.length = 0

  act(() => surface.store().dispatch({ type: 'save-pressed' }))

  expect(log).toEqual(['save first by a'])
})

test('unmounting stops what is running, and an event heard after that starts nothing', () => {
  const log: string[] = []
  const surface = rendered({ label: 'a', log })
  const store = surface.store()
  log.length = 0

  surface.unmount()
  act(() => store.dispatch({ type: 'save-pressed' }))

  expect(log).toEqual(['stop listening first'])
  expect(store.getSnapshot().saves).toBe(1)
})

test("handlers are the latest render's, and the reducer and the initial state are the first render's", () => {
  const log: string[] = []
  const surface = rendered({ label: 'a', log })
  const first = surface.store()
  const ignoring: EffectReducer<Form, FormEvent, FormEffect> = (state) => state
  surface.render({
    label: 'b',
    log,
    reducer: ignoring,
    initialState: () => ({ name: 'other', saves: 0, other: 0 }),
  })
  log.length = 0

  act(() => surface.store().dispatch({ type: 'save-pressed' }))

  expect(surface.store()).toBe(first)
  expect(log).toEqual(['save first by b'])
})

test('a component reading a slice renders again when its slice changes and not when the rest of the state does', () => {
  const log: string[] = []
  const surface = rendered({ label: 'a', log })
  log.length = 0

  act(() => surface.store().dispatch({ type: 'other-pressed' }))
  expect(log).toEqual([])

  act(() => surface.store().dispatch({ type: 'name-typed', name: 'second' }))
  expect(log).toEqual(['committed second'])
})

interface Saved {
  name: string
  saves: number
}

const sameSaved = (before: Saved, after: Saved) => before.name === after.name && before.saves === after.saves

function SavedLine({ store, log }: { store: EffectStore<Form, FormEvent>; log: string[] }) {
  const saved = useSelector(store, (state) => ({ name: state.name, saves: state.saves }), sameSaved)
  useLayoutEffect(() => {
    log.push(`rendered ${saved.name} ${saved.saves}`)
  })
  useLayoutEffect(() => {
    log.push(`new slice ${saved.name} ${saved.saves}`)
  }, [saved, log])
  return (
    <p>
      {saved.name} {saved.saves}
    </p>
  )
}

interface SavedSurfaceProps {
  log: string[]
  parentReadsOther: boolean
  onStore: SurfaceProps['onStore']
}

function SavedSurface({ log, parentReadsOther, onStore }: SavedSurfaceProps) {
  const store = useEffectStore(formReducer, () => ({ name: 'first', saves: 0, other: 0 }), {
    save: () => undefined,
    listen: () => undefined,
  })
  onStore(store)
  const other = useSelector(store, (state) => (parentReadsOther ? state.other : 0))
  return (
    <>
      <SavedLine store={store} log={log} />
      <p>{other}</p>
    </>
  )
}

function renderedSaved(log: string[], parentReadsOther: boolean) {
  let shown: EffectStore<Form, FormEvent> | undefined
  const root = createRoot(document.createElement('div'))
  roots.push(root)
  act(() =>
    root.render(
      <StrictMode>
        <SavedSurface
          log={log}
          parentReadsOther={parentReadsOther}
          onStore={(store) => {
            shown = store
          }}
        />
      </StrictMode>,
    ),
  )
  if (!shown) throw new Error('The surface never rendered.')
  log.length = 0
  return shown
}

test("under StrictMode, a component reading an object slice its selector builds anew renders again when the slice's contents change and not when the rest of the state does", () => {
  const log: string[] = []
  const store = renderedSaved(log, false)

  act(() => store.dispatch({ type: 'other-pressed' }))
  expect(log).toEqual([])

  act(() => store.dispatch({ type: 'name-typed', name: 'second' }))
  act(() => store.dispatch({ type: 'save-pressed' }))
  act(() => store.dispatch({ type: 'name-typed', name: 'second' }))
  expect(log).toEqual(['rendered second 0', 'new slice second 0', 'rendered second 1', 'new slice second 1'])
})

test('an object slice keeps its value when its parent renders it again with the same contents', () => {
  const log: string[] = []
  const store = renderedSaved(log, true)

  act(() => store.dispatch({ type: 'other-pressed' }))

  expect(log).toEqual(['rendered first 0'])
})

const savedOf = (state: Form): Saved => ({ name: state.name, saves: state.saves })

const sameName = (before: Saved, after: Saved) => before.name === after.name

function SavedCount({ store, counted }: { store: EffectStore<Form, FormEvent>; counted: boolean }) {
  const saved = useSelector(store, savedOf, counted ? sameSaved : sameName)
  return <p>{counted ? `${saved.name} ${saved.saves}` : saved.name}</p>
}

test('a slice reads the state again when its isEqual changes, though the state and the selector have not', () => {
  const holder = document.createElement('div')
  const root = createRoot(holder)
  roots.push(root)
  const store = createEffectStore(formReducer, () => ({ name: 'first', saves: 0, other: 0 }))
  const render = (counted: boolean) =>
    act(() =>
      root.render(
        <StrictMode>
          <SavedCount store={store} counted={counted} />
        </StrictMode>,
      ),
    )
  render(false)
  act(() => store.dispatch({ type: 'save-pressed' }))

  render(true)

  expect(holder.textContent).toBe('first 1')
})

type Named = { type: 'named'; name: string }

function UnsetName({ store }: { store: EffectStore<string | undefined, Named> }) {
  return <p>{useSelector(store, (name) => name ?? 'no name')}</p>
}

test('a store whose state is undefined is read like any other', () => {
  const holder = document.createElement('div')
  const root = createRoot(holder)
  roots.push(root)
  const store = createEffectStore<string | undefined, Named, Typed>(
    (_name, event) => event.name,
    () => undefined,
  )

  act(() => root.render(<UnsetName store={store} />))
  expect(holder.textContent).toBe('no name')

  act(() => store.dispatch({ type: 'named', name: 'first' }))
  expect(holder.textContent).toBe('first')
})

function SavesWhenLabelled({ label, dispatch }: { label: string; dispatch: (event: FormEvent) => void }) {
  useLayoutEffect(() => {
    if (label === 'b') dispatch({ type: 'save-pressed' })
  }, [label, dispatch])
  return null
}

function SurfaceWithChild({ label, log }: { label: string; log: string[] }) {
  const store = useEffectStore(formReducer, () => ({ name: 'first', saves: 0, other: 0 }), {
    save: (_state, effect) => {
      log.push(`save ${effect.name} by ${label}`)
    },
    listen: () => undefined,
  })
  return <SavesWhenLabelled label={label} dispatch={store.dispatch} />
}

test('an event a child dispatches from its layout effect is carried out by the handlers of the render it commits with', () => {
  const log: string[] = []
  const root = createRoot(document.createElement('div'))
  roots.push(root)
  const render = (label: string) =>
    act(() =>
      root.render(
        <StrictMode>
          <SurfaceWithChild label={label} log={log} />
        </StrictMode>,
      ),
    )
  render('a')

  render('b')

  expect(log).toEqual(['save first by b'])
})

test('a surface drawn to a string shows the slice of its initial state, and starts none of its effects', async () => {
  const { renderToString } = await import('react-dom/server')
  const log: string[] = []

  const html = renderToString(<Surface label="a" log={log} onStore={() => {}} />)

  expect(html).toBe('<p>first</p>')
  expect(log).toEqual([])
})

function DirectDraft({ onStore }: { onStore: (store: ReturnType<typeof createDraft>) => void }) {
  const store = useLocalStore(createDraft)
  onStore(store)
  const text = useStore(store)
  return <p>{text}</p>
}

function createDraft() {
  return createStore('initial', (_read, publish) => ({ edit: (next: string) => publish(next) }))
}

test('useLocalStore keeps one plain store across renders and useStore updates on changes and renders to a string', async () => {
  const { renderToString } = await import('react-dom/server')
  expect(renderToString(<DirectDraft onStore={() => {}} />)).toBe('<p>initial</p>')

  const holder = document.createElement('div')
  const root = createRoot(holder)
  roots.push(root)
  let store: ReturnType<typeof createDraft> | undefined
  act(() =>
    root.render(
      <StrictMode>
        <DirectDraft
          onStore={(next) => {
            store = next
          }}
        />
      </StrictMode>,
    ),
  )
  const first = store!
  expect(holder.textContent).toBe('initial')

  act(() => first.edit('updated'))
  expect(store).toBe(first)
  expect(holder.textContent).toBe('updated')
})

function MountedBridge({ log }: { log: string[] }) {
  useMount(() => {
    log.push('mounted')
    return () => void log.push('unmounted')
  })
  return null
}

test('useMount connects on mount and runs cleanup on unmount', () => {
  const log: string[] = []
  const root = createRoot(document.createElement('div'))
  roots.push(root)

  act(() => root.render(<MountedBridge log={log} />))
  expect(log).toEqual(['mounted'])

  act(() => root.unmount())
  expect(log).toEqual(['mounted', 'unmounted'])
})

function MountedValueBridge({
  label,
  active,
  onAttach,
}: {
  label: string
  active?: boolean
  onAttach: (read: () => string) => () => void
}) {
  useMountWith(label, onAttach, active)
  return null
}

test('useMountWith connects once on mount and always reads the latest rendered value', () => {
  let attaches = 0
  let detaches = 0
  let current = null as (() => string) | null
  const onAttach = (read: () => string) => {
    attaches += 1
    current = read
    return () => {
      detaches += 1
      current = null
    }
  }
  const root = createRoot(document.createElement('div'))
  roots.push(root)

  act(() => root.render(<MountedValueBridge label="first" onAttach={onAttach} />))
  expect(attaches).toBe(1)
  expect(current!()).toBe('first')

  act(() => root.render(<MountedValueBridge label="second" onAttach={onAttach} />))
  expect(attaches).toBe(1)
  expect(current!()).toBe('second')

  act(() => root.render(<MountedValueBridge label="hidden" active={false} onAttach={onAttach} />))
  expect(detaches).toBe(1)
  expect(current).toBeNull()

  act(() => root.render(<MountedValueBridge label="back" active={true} onAttach={onAttach} />))
  expect(attaches).toBe(2)
  expect(current!()).toBe('back')

  act(() => root.unmount())
  expect(detaches).toBe(2)
  expect(current).toBeNull()
})
