import type { ComponentType, ReactNode } from 'react'
import { useMount, useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

type DeferredState<Props extends object> =
  | { status: 'idle' }
  | { status: 'preload-failed' }
  | { status: 'ready'; Component: ComponentType<Props> }
  | { status: 'failed'; error: unknown }

export interface DeferredComponent<Props extends object> {
  (props: Props): ReactNode
  preload: () => Promise<void>
  useSettled: () => boolean
}

export interface DeferredComponentOptions<Props extends object> {
  fallback?: ComponentType<Props>
}

// React: committing a <Suspense> fallback sets a global 300ms FALLBACK_THROTTLE_MS before resolved content can paint, turning a 3ms local chunk import behind fallback={null} into a 300ms blank flash.
export function deferredComponent<Props extends object>(
  load: () => Promise<ComponentType<Props>>,
  options?: DeferredComponentOptions<Props>,
): DeferredComponent<Props> {
  let inFlight: Promise<void> | undefined
  let mountedCount = 0
  const Fallback = options?.fallback

  const store = createStore<
    DeferredState<Props>,
    {
      preload: () => Promise<void>
      mount: () => () => void
    }
  >({ status: 'idle' }, (read, publish) => {
    const preload = (): Promise<void> => {
      const current = read()
      if (current.status === 'ready') return Promise.resolve()
      if (inFlight) return inFlight
      if (current.status === 'failed' || current.status === 'preload-failed') publish({ status: 'idle' })
      const request = load().then(
        (Component) => {
          if (inFlight === request) inFlight = undefined
          publish({ status: 'ready', Component })
        },
        (error: unknown) => {
          if (inFlight === request) inFlight = undefined
          if (mountedCount > 0) publish({ status: 'failed', error })
          else publish({ status: 'preload-failed' })
        },
      )
      inFlight = request
      return request
    }

    const mount = () => {
      mountedCount += 1
      if (read().status !== 'ready') void preload()
      return () => {
        mountedCount -= 1
        if (mountedCount === 0 && read().status === 'failed') publish({ status: 'idle' })
      }
    }

    return { preload, mount }
  })

  function DeferredView(props: Props): ReactNode {
    const state = useStore(store)
    useMount(store.mount)
    if (state.status === 'ready') {
      const Loaded = state.Component
      return <Loaded {...props} />
    }
    if (Fallback) return <Fallback {...props} />
    if (state.status === 'failed') throw state.error
    return null
  }

  DeferredView.preload = store.preload
  DeferredView.useSettled = () => useStore(store).status !== 'idle'
  return DeferredView
}
