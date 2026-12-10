import { createStore } from '~/lib/store'

export function createSettingsRequestStore() {
  return createStore(false, (read, publish) => ({
    complete: (id: string, send: (text: string) => void) => {
      if (read()) return
      publish(true)
      send(`I've saved the test settings for ${id}.`)
    },
  }))
}
