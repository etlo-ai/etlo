import { createStore } from '~/lib/store'

export function createConnectorSettingsDialog() {
  return createStore(false, (_read, publish) => ({
    setOpen: (open: boolean) => publish(open),
    close: () => publish(false),
  }))
}

export function createConnectorRemoval() {
  return createStore(false, (_read, publish) => ({
    open: () => publish(true),
    setOpen: (open: boolean) => publish(open),
    confirm: (remove: () => Promise<unknown>) => {
      void remove().then(
        () => publish(false),
        () => {},
      )
    },
  }))
}
