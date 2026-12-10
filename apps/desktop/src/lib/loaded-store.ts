export function createLoadedStore<Value>(load: (key: string) => Promise<Value>) {
  const loaded = new Map<string, Value>()
  const loading = new Set<string>()
  const listeners = new Set<() => void>()

  return {
    ask: (key: string) => {
      if (loaded.has(key) || loading.has(key)) return
      loading.add(key)
      load(key).then(
        (value) => {
          loading.delete(key)
          loaded.set(key, value)
          for (const listener of listeners) listener()
        },
        () => void loading.delete(key),
      )
    },
    read: (key: string) => loaded.get(key),
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}
