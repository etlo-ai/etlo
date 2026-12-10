import type { Exec } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

export interface LinkFieldState {
  open: boolean
}

export type LinkFieldEvent =
  | { type: 'link-pressed'; linked: boolean }
  | { type: 'link-shortcut-pressed'; linked: boolean }
  | { type: 'field-done' }
  | { type: 'toolbar-hidden' }

export type LinkFieldEffect = { type: 'watch-editor' } | { type: 'take-off-link' }

const initialLinkField: LinkFieldState = { open: false }

export function startLinkField(exec: Exec<LinkFieldEffect>): LinkFieldState {
  exec({ type: 'watch-editor' })
  return initialLinkField
}

export const linkFieldOpen = (state: LinkFieldState) => state.open

export function linkFieldReducer(
  state: LinkFieldState,
  event: LinkFieldEvent,
  exec: Exec<LinkFieldEffect>,
): LinkFieldState {
  switch (event.type) {
    case 'link-pressed':
    case 'link-shortcut-pressed':
      if (event.linked) {
        exec({ type: 'take-off-link' })
        return state
      }
      return state.open ? state : { open: true }
    case 'field-done':
    case 'toolbar-hidden':
      return state.open ? { open: false } : state
  }
}

export function createLinkUrlStore() {
  return createStore('', (_read, publish) => ({
    edit: (value: string) => publish(value),
  }))
}

export function formatLinkHref(raw: string): string | null {
  const href = raw.trim()
  if (href === '') return null
  return /^[a-z][a-z\d+.-]*:/i.test(href) ? href : `https://${href}`
}
