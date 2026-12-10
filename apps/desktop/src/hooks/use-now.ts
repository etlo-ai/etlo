import { useSyncExternalStore } from 'react'

export function createClock(everyMs: number) {
  let now = Date.now()
  let timer: ReturnType<typeof setInterval> | undefined
  const listeners = new Set<() => void>()

  const tick = () => {
    now = Date.now()
    for (const listener of listeners) listener()
  }

  return {
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      if (!timer) {
        // React: useSyncExternalStore reads getSnapshot again right after subscribe, so refreshing now here without notifying updates the first subscriber.
        now = Date.now()
        timer = setInterval(tick, everyMs)
      }
      return () => {
        listeners.delete(listener)
        if (listeners.size > 0) return
        clearInterval(timer)
        timer = undefined
      }
    },
    read: () => now,
  }
}

const minuteClock = createClock(60_000)

export function useNow() {
  return useSyncExternalStore(minuteClock.subscribe, minuteClock.read)
}
