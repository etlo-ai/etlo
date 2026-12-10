import { createStore } from '~/lib/store'
import { toggledStream, type StreamPicks } from './stream-selection'

interface StreamSettingsState {
  picks: StreamPicks
  confirmedHosts: string[]
}

const INITIAL_SETTINGS: StreamSettingsState = { picks: {}, confirmedHosts: [] }

export function createStreamSettingsStore() {
  return createStore(INITIAL_SETTINGS, (read, publish) => ({
    toggle: (name: string, checked: boolean, savedEnabled: boolean) => {
      const state = read()
      publish({ ...state, picks: toggledStream(state.picks, name, checked, savedEnabled) })
    },
    resetPicks: () => {
      const state = read()
      if (Object.keys(state.picks).length > 0) publish({ ...state, picks: {} })
    },
    confirmHosts: (hosts: string[]) => {
      const state = read()
      publish({ ...state, confirmedHosts: [...new Set([...state.confirmedHosts, ...hosts])] })
    },
  }))
}

export function createResyncDialogStore() {
  return createStore(false, (_read, publish) => ({
    open: () => publish(true),
    setOpen: (open: boolean) => publish(open),
  }))
}
