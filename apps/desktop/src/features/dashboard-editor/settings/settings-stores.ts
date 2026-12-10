import { createStore } from '~/lib/store'

export type SettingsTab = 'data' | 'style' | 'behaviour'

export function createDisclosureStore(initial = false) {
  return createStore(initial, (read, publish) => ({
    open: () => publish(true),
    close: () => publish(false),
    setOpen: (open: boolean) => publish(open),
    toggle: () => publish(!read()),
  }))
}

export function createSettingsTabStore(initial: SettingsTab = 'data') {
  return createStore(initial, (_read, publish) => ({
    select: (tab: SettingsTab) => publish(tab),
  }))
}
