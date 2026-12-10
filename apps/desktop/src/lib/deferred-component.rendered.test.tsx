import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, describe, expect, test } from 'bun:test'
import { Component, act, type ComponentType, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { deferredComponent } from '~/lib/deferred-component'

GlobalRegistrator.register()
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<Value>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

class ErrorCatcher extends Component<
  { onError: (error: unknown) => void; children: ReactNode },
  { caught: boolean }
> {
  override state = { caught: false }

  static getDerivedStateFromError() {
    return { caught: true }
  }

  override componentDidCatch(error: unknown) {
    this.props.onError(error)
  }

  override render() {
    return this.state.caught ? <p>caught</p> : this.props.children
  }
}

let container: HTMLDivElement | undefined
let root: Root | undefined

function mount(element: ReactNode) {
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  act(() => {
    root!.render(element)
  })
  return container
}

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount()
    })
    root = undefined
  }
  container?.remove()
  container = undefined
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

describe('deferredComponent', () => {
  test('renders nothing until loaded, then commits immediately without Suspense', async () => {
    const pending = deferred<ComponentType<{ label: string }>>()
    const View = deferredComponent(() => pending.promise)

    const host = mount(<View label="Metrics" />)
    expect(host.textContent).toBe('')

    await act(async () => {
      pending.resolve(({ label }) => <h1>{label}</h1>)
      await pending.promise
    })

    expect(host.textContent).toBe('Metrics')
  })

  test('renders synchronously on first mount after preload resolves and deduplicates loads', async () => {
    let calls = 0
    const pending = deferred<ComponentType<{ label: string }>>()
    const View = deferredComponent(() => {
      calls += 1
      return pending.promise
    })

    const first = View.preload()
    const second = View.preload()
    expect(calls).toBe(1)

    pending.resolve(({ label }) => <h1>{label}</h1>)
    await Promise.all([first, second])

    const host = mount(<View label="Connectors" />)
    expect(host.textContent).toBe('Connectors')
    expect(calls).toBe(1)
  })

  test('ignores a failed background preload, throws when mounted, and resets for retry after unmount', async () => {
    let attempt = 0
    const View = deferredComponent(async () => {
      attempt += 1
      if (attempt <= 2) throw new Error(`boom-${attempt}`)
      return ({ label }: { label: string }) => <h1>{label}</h1>
    })

    await View.preload()
    expect(attempt).toBe(1)

    const errors: unknown[] = []
    const host = mount(
      <ErrorCatcher onError={(error) => void errors.push(error)}>
        <View label="Data" />
      </ErrorCatcher>,
    )
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(attempt).toBe(2)
    expect(errors).toHaveLength(1)
    expect((errors[0] as Error).message).toBe('boom-2')
    expect(host.textContent).toBe('caught')

    await act(async () => {
      root!.render(<View label="Data" />)
      await Promise.resolve()
      await Promise.resolve()
    })
    expect(attempt).toBe(3)
    expect(host.textContent).toBe('Data')
  })

  test('useSettled reports false while idle and true once a preload succeeds or fails in the background', async () => {
    const pending = deferred<ComponentType<{ label: string }>>()
    const View = deferredComponent(() => pending.promise)

    function Probe() {
      return <span>{View.useSettled() ? 'settled' : 'idle'}</span>
    }

    const host = mount(<Probe />)
    expect(host.textContent).toBe('idle')

    const preload = View.preload()
    expect(host.textContent).toBe('idle')

    await act(async () => {
      pending.resolve(({ label }) => <h1>{label}</h1>)
      await preload
    })
    expect(host.textContent).toBe('settled')

    const failing = deferred<ComponentType<{ label: string }>>()
    const FailingView = deferredComponent(() => failing.promise)

    function FailingProbe() {
      return <span>{FailingView.useSettled() ? 'settled' : 'idle'}</span>
    }

    act(() => {
      root!.render(<FailingProbe />)
    })
    expect(host.textContent).toBe('idle')

    const failedPreload = FailingView.preload()
    await act(async () => {
      failing.reject(new Error('chunk failed'))
      await failedPreload
    })
    expect(host.textContent).toBe('settled')
  })
})
