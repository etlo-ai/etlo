import { readStored, writeStored } from '~/lib/storage'
import { createStore } from '~/lib/store'

const STORAGE_KEY = 'etlo:chat-context-open'

export interface OpenStorage {
  read: () => string | null
  write: (value: string) => void
}

function createContextCardOpenStore(storage: OpenStorage) {
  return createStore(storage.read() !== 'false', (read, publish) => ({
    toggle: () => {
      const next = !read()
      publish(next)
      storage.write(String(next))
    },
  }))
}

export const contextCardOpen = createContextCardOpenStore({
  read: () => readStored(STORAGE_KEY),
  write: (value) => writeStored(STORAGE_KEY, value),
})

export function createSourceRowsStore() {
  return createStore(false, (read, publish) => ({
    toggle: () => publish(!read()),
  }))
}
