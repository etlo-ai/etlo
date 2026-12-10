import { createStore } from '~/lib/store'

export function createNetworkSettingsStore() {
  return createStore(false, (_read, publish) => ({
    setOpen: (open: boolean) => publish(open),
  }))
}

export function networkSettingsShown(open: boolean, incomplete: boolean): boolean {
  return open || incomplete
}
