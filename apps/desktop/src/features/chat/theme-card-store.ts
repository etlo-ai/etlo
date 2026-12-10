import type { Theme } from '@etlo/theme'
import { NO_THEME_CARDS, themeCardsReducer, type ThemeCardEvent } from '~/features/chat/theme-card-reducer'
import type { Exec } from '~/lib/effect-store'
import { createStore } from '~/lib/store'
import type { PreviewedTheme } from '~shared/theme-choices'

export function createThemeCardsStore(preview: (next: PreviewedTheme | undefined) => void) {
  return createStore(NO_THEME_CARDS, (read, publish) => ({
    dispatch: (event: ThemeCardEvent) => {
      const before = read()
      const next = themeCardsReducer(before, event)
      if (next === before) return
      publish(next)
      if (next.preview?.theme !== before.preview?.theme) {
        preview(next.preview ? { theme: next.preview.theme, appearance: undefined } : undefined)
      }
    },
  }))
}

export interface ThemeCardSessionState {
  busy: boolean
  activeCall: number
}

export type ThemeCardSessionEvent =
  | { type: 'keep-pressed' }
  | { type: 'undo-pressed' }
  | { type: 'action-finished'; call: number }

export type ThemeCardSessionEffect =
  | { type: 'arrive-live'; card: string; theme: Theme }
  | { type: 'run-keep'; call: number }
  | { type: 'run-undo'; call: number }

export const initialThemeCardSession: ThemeCardSessionState = { busy: false, activeCall: 0 }

export function startThemeCardSession(
  arrival: { streaming: boolean; card: string; theme: Theme | undefined },
  exec: Exec<ThemeCardSessionEffect>,
): ThemeCardSessionState {
  if (arrival.streaming && arrival.theme) {
    exec({ type: 'arrive-live', card: arrival.card, theme: arrival.theme })
  }
  return initialThemeCardSession
}

export function themeCardSessionReducer(
  state: ThemeCardSessionState,
  event: ThemeCardSessionEvent,
  exec: Exec<ThemeCardSessionEffect>,
): ThemeCardSessionState {
  switch (event.type) {
    case 'keep-pressed': {
      if (state.busy) return state
      const call = state.activeCall + 1
      exec({ type: 'run-keep', call })
      return { busy: true, activeCall: call }
    }
    case 'undo-pressed': {
      if (state.busy) return state
      const call = state.activeCall + 1
      exec({ type: 'run-undo', call })
      return { busy: true, activeCall: call }
    }
    case 'action-finished':
      if (!state.busy || event.call !== state.activeCall) return state
      return { busy: false, activeCall: state.activeCall }
  }
}

export function cardBusy(state: ThemeCardSessionState) {
  return state.busy
}
