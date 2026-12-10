export interface ReadableStore<State> {
  getSnapshot: () => State
  subscribe: (listener: () => void) => () => void
}

export function createStore<State, Methods extends object>(
  initial: State,
  build: (read: () => State, publish: (next: State) => void) => Methods,
  isEqual: (before: State, after: State) => boolean = Object.is,
): ReadableStore<State> & Methods {
  let current = initial
  const listeners = new Set<() => void>()

  function read() {
    return current
  }

  function publish(next: State) {
    if (isEqual(current, next)) return
    current = next
    for (const listener of listeners) listener()
  }

  function subscribe(listener: () => void) {
    listeners.add(listener)
    return () => void listeners.delete(listener)
  }

  return { getSnapshot: read, subscribe, ...build(read, publish) }
}

export function createToggleStore(initial = false) {
  return createStore(initial, (read, publish) => ({
    setOpen: (open: boolean) => publish(open),
    toggle: () => publish(!read()),
  }))
}

export function createTextStore(initial = '') {
  return createStore(initial, (_read, publish) => ({
    edit: (value: string) => publish(value),
    clear: () => publish(''),
  }))
}
