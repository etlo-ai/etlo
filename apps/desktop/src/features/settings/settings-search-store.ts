import { createStore } from '~/lib/store'

export function createSettingsSearch() {
  let wasOpen = false
  return createStore('', (_read, publish) => ({
    edit: (query: string) => publish(query),
    clear: () => publish(''),
    attachOpen: (open: boolean) => (node: HTMLElement | null) => {
      if (!node) {
        wasOpen = false
        return
      }
      if (open && !wasOpen) publish('')
      wasOpen = open
    },
  }))
}
