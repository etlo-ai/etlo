import type { Exec } from '~/lib/effect-store'

export type LiveValuePickerOpenedBy = 'toolbar' | 'braces'

export interface PickerSpot {
  top: number
  left: number
}

export type LiveValuePickerState =
  | { open: false }
  | { open: true; by: LiveValuePickerOpenedBy; at: PickerSpot; query: string; active: string | null }

export type PickerFocusMovedTo = 'text' | 'toolbar' | 'elsewhere'

export type LiveValuePickerEvent =
  | { type: 'opened'; by: LiveValuePickerOpenedBy; at: PickerSpot }
  | { type: 'query-typed'; query: string }
  | { type: 'moved'; by: 1 | -1; among: readonly string[] }
  | { type: 'picked'; source: string }
  | { type: 'entered'; among: readonly string[] }
  | { type: 'escaped' }
  | { type: 'blurred'; to: PickerFocusMovedTo }

export type LiveValuePickerEffect =
  | { type: 'watch-editor' }
  | { type: 'insert'; by: LiveValuePickerOpenedBy; source: string }
  | { type: 'focus-text' }
  | { type: 'leave' }

export const initialLiveValuePicker: LiveValuePickerState = { open: false }

export function startLiveValuePicker(exec: Exec<LiveValuePickerEffect>): LiveValuePickerState {
  exec({ type: 'watch-editor' })
  return initialLiveValuePicker
}

export function activeLiveValue(state: LiveValuePickerShown, sources: readonly string[]): string | null {
  if (!state.open) return null
  if (state.active !== null && sources.includes(state.active)) return state.active
  return sources[0] ?? null
}

type OpenPicker = Extract<LiveValuePickerState, { open: true }>

function inserted(state: OpenPicker, source: string | null, exec: Exec<LiveValuePickerEffect>) {
  if (source === null) return state
  exec({ type: 'insert', by: state.by, source })
  return initialLiveValuePicker
}

function openPickerReducer(
  state: OpenPicker,
  event: Exclude<LiveValuePickerEvent, { type: 'opened' }>,
  exec: Exec<LiveValuePickerEffect>,
): LiveValuePickerState {
  switch (event.type) {
    case 'query-typed':
      return { ...state, query: event.query, active: null }
    case 'moved': {
      if (event.among.length === 0) return state
      const current = activeLiveValue(state, event.among)
      const index = current === null ? 0 : event.among.indexOf(current)
      const next = (index + event.by + event.among.length) % event.among.length
      return { ...state, active: event.among[next] ?? null }
    }
    case 'picked':
      return inserted(state, event.source, exec)
    case 'entered':
      return inserted(state, activeLiveValue(state, event.among), exec)
    case 'escaped':
      exec({ type: 'focus-text' })
      return initialLiveValuePicker
    case 'blurred':
      if (event.to !== 'elsewhere') return state
      exec({ type: 'leave' })
      return initialLiveValuePicker
  }
}

export function liveValuePickerReducer(
  state: LiveValuePickerState,
  event: LiveValuePickerEvent,
  exec: Exec<LiveValuePickerEffect>,
): LiveValuePickerState {
  if (event.type === 'opened') return { open: true, by: event.by, at: event.at, query: '', active: null }
  return state.open ? openPickerReducer(state, event, exec) : state
}

export type LiveValuePickerShown =
  | { open: false }
  | { open: true; at: PickerSpot; query: string; active: string | null }

export function pickerShown(state: LiveValuePickerState): LiveValuePickerShown {
  if (!state.open) return initialLiveValuePicker
  const { at, query, active } = state
  return { open: true, at, query, active }
}

export function samePickerShown(before: LiveValuePickerShown, after: LiveValuePickerShown) {
  if (!before.open || !after.open) return before.open === after.open
  return before.at === after.at && before.query === after.query && before.active === after.active
}

const GAP_PX = 4

export function pickerSpot(
  caret: { left: number; bottom: number },
  box: { left: number; top: number; width: number },
  pickerWidthPx: number,
): PickerSpot {
  const left = Math.min(caret.left - box.left, box.width - pickerWidthPx)
  return { top: caret.bottom - box.top + GAP_PX, left: Math.max(0, left) }
}

const BRACES = '{{'

export const opensPicker = (textBefore: string, typed: string) =>
  typed === '{' && textBefore.endsWith('{') && !textBefore.endsWith(BRACES)

interface TextRange {
  from: number
  to: number
}

export function insertionRange(
  by: LiveValuePickerOpenedBy,
  selection: TextRange,
  textBefore: string,
): TextRange {
  if (by === 'braces' && textBefore === BRACES) {
    return { from: selection.from - BRACES.length, to: selection.to }
  }
  return selection
}

export const BRACES_LENGTH = BRACES.length
