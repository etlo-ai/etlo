import { useSyncExternalStore } from 'react'

let unauthorized = false
const listeners = new Set<() => void>()

function notify() {
  for (const listener of listeners) listener()
}

export function markUnauthorized() {
  if (unauthorized) return
  unauthorized = true
  notify()
}

export function clearUnauthorized() {
  if (!unauthorized) return
  unauthorized = false
  notify()
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

export function useUnauthorized() {
  return useSyncExternalStore(subscribe, () => unauthorized)
}
