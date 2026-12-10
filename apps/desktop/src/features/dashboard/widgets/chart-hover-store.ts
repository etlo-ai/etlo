import { createStore } from '~/lib/store'

export function createChartHoverStore<Value>(isSame?: (a: Value, b: Value) => boolean) {
  return createStore(null as Value | null, (read, publish) => ({
    set: (next: Value | null): boolean => {
      const current = read()
      if (current === next) return false
      if (current !== null && next !== null && isSame?.(current, next)) return false
      publish(next)
      return true
    },
    clear: (): boolean => {
      if (read() === null) return false
      publish(null)
      return true
    },
  }))
}
