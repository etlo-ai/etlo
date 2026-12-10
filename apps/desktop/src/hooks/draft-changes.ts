import type { EngineEvent } from '~/lib/engine'

export type DraftChange = Extract<EngineEvent, { type: 'draft-changed' }>

const listeners = new Set<(change: DraftChange) => void>()

export function noteDraftChange(change: DraftChange) {
  for (const listener of listeners) listener(change)
}

export function onDraftChange(listener: (change: DraftChange) => void) {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}
