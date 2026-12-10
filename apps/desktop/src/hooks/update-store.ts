import type { DesktopBridge, UpdateState } from '~/lib/desktop'

export function createUpdateStore(updater: Pick<DesktopBridge, 'getUpdate' | 'onUpdate'> | undefined) {
  let state: UpdateState = { status: 'idle' }
  let stopHearing: (() => void) | undefined
  const listeners = new Set<() => void>()

  const set = (next: UpdateState) => {
    state = next
    for (const listener of listeners) listener()
  }

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      if (updater && !stopHearing) {
        stopHearing = updater.onUpdate(set)
        updater.getUpdate().then(set, () => {})
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        stopHearing?.()
        stopHearing = undefined
      }
    },
    read: () => state,
  }
}
