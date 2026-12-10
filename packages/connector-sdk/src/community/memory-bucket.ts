import type { CommunityBucket } from './handler.ts'

export function memoryBucket(objects: Record<string, string> = {}) {
  const store = new Map(Object.entries(objects))
  const bucket: CommunityBucket = {
    get: async (key) => {
      const text = store.get(key)
      return text === undefined ? null : { text: async () => text }
    },
    put: async (key, value, options) => {
      if (options?.onlyIf?.etagDoesNotMatch === '*' && store.has(key)) return null
      store.set(key, value)
      return { key }
    },
    delete: async (keys) => {
      for (const key of keys) store.delete(key)
    },
    list: async ({ prefix }) => {
      const keys = [...store.keys()].filter((key) => key.startsWith(prefix))
      return { objects: keys.map((key) => ({ key })), truncated: false }
    },
  }
  const json = (key: string) => {
    const text = store.get(key)
    return text === undefined ? undefined : (JSON.parse(text) as unknown)
  }
  return { bucket, json, keys: () => [...store.keys()].sort() }
}
