import { createStore } from '~/lib/store'

export const DIMMED_SERIES_OPACITY = 0.22

const EMPTY_HIDDEN: ReadonlySet<string> = new Set()

export interface SeriesVisibility {
  hidden: ReadonlySet<string>
  hovered: string | null
}

export interface SeriesVisibilityState {
  signature: string
  hidden: ReadonlySet<string>
  hovered: string | null
  restoredFromSolo: string | null
}

export interface ResolveVisibilityOptions {
  signature?: string
  disabled?: boolean
}

export interface SoloOptions {
  signature?: string
  fromDoubleClick?: boolean
}

export interface LegendClickModifiers {
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  detail: number
}

export type LegendClickIntent = 'pick' | 'solo' | 'toggle' | 'ignore'

const INITIAL_STATE: SeriesVisibilityState = {
  signature: '',
  hidden: EMPTY_HIDDEN,
  hovered: null,
  restoredFromSolo: null,
}

function defaultSignature(seriesKeys: readonly string[]): string {
  return seriesKeys.join('\0')
}

function activeHidden(state: SeriesVisibilityState, signature: string): ReadonlySet<string> {
  return state.signature === signature ? state.hidden : EMPTY_HIDDEN
}

function activeHovered(state: SeriesVisibilityState, signature: string): string | null {
  return state.signature === signature ? state.hovered : null
}

function activeRestoredFromSolo(state: SeriesVisibilityState, signature: string): string | null {
  return state.signature === signature ? state.restoredFromSolo : null
}

function isSoloed(key: string, seriesKeys: readonly string[], hidden: ReadonlySet<string>): boolean {
  return seriesKeys.length > 1 && !hidden.has(key) && hidden.size === seriesKeys.length - 1
}

function visibleCount(seriesKeys: readonly string[], hidden: ReadonlySet<string>): number {
  let count = 0
  for (const key of seriesKeys) {
    if (!hidden.has(key)) count += 1
  }
  return count
}

function nextToggledState(
  current: SeriesVisibilityState,
  key: string,
  seriesKeys: readonly string[],
  signature: string,
): SeriesVisibilityState {
  const hidden = activeHidden(current, signature)
  const hovered = activeHovered(current, signature)
  if (hidden.has(key)) {
    const nextHidden = new Set(hidden)
    nextHidden.delete(key)
    return { signature, hidden: nextHidden, hovered, restoredFromSolo: null }
  }
  if (visibleCount(seriesKeys, hidden) <= 1) {
    return {
      signature,
      hidden: EMPTY_HIDDEN,
      hovered,
      restoredFromSolo: seriesKeys.length > 1 ? key : null,
    }
  }
  const nextHidden = new Set(hidden)
  nextHidden.add(key)
  return {
    signature,
    hidden: nextHidden,
    hovered: hovered === key ? null : hovered,
    restoredFromSolo: null,
  }
}

function nextSoloState(
  current: SeriesVisibilityState,
  key: string,
  seriesKeys: readonly string[],
  signature: string,
  fromDoubleClick: boolean,
): SeriesVisibilityState {
  const hidden = activeHidden(current, signature)
  const hovered = activeHovered(current, signature)
  const restored = activeRestoredFromSolo(current, signature)
  if (isSoloed(key, seriesKeys, hidden) || (fromDoubleClick && restored === key)) {
    return { signature, hidden: EMPTY_HIDDEN, hovered, restoredFromSolo: null }
  }
  const nextHidden = new Set(seriesKeys.filter((candidate) => candidate !== key))
  return {
    signature,
    hidden: nextHidden,
    hovered: hovered !== null && nextHidden.has(hovered) ? null : hovered,
    restoredFromSolo: null,
  }
}

export function resolveSeriesVisibility(
  state: SeriesVisibilityState,
  seriesKeys: readonly string[],
  options: ResolveVisibilityOptions = {},
): SeriesVisibility {
  if (options.disabled) return { hidden: EMPTY_HIDDEN, hovered: null }
  const signature = options.signature ?? defaultSignature(seriesKeys)
  if (state.signature !== signature) return { hidden: EMPTY_HIDDEN, hovered: null }
  return { hidden: state.hidden, hovered: state.hovered }
}

export function seriesOpacity(key: string, hovered: string | null): number {
  if (hovered === null || hovered === key) return 1
  return DIMMED_SERIES_OPACITY
}

export function legendClickIntent(modifiers: LegendClickModifiers, canPick: boolean): LegendClickIntent {
  if (modifiers.metaKey || modifiers.ctrlKey) return canPick ? 'pick' : 'ignore'
  if (modifiers.detail >= 2) return 'ignore'
  if (modifiers.altKey || modifiers.shiftKey) return 'solo'
  return 'toggle'
}

export function createSeriesVisibilityStore() {
  return createStore(INITIAL_STATE, (read, publish) => ({
    toggle(key: string, seriesKeys: readonly string[], signature = defaultSignature(seriesKeys)) {
      if (!seriesKeys.includes(key)) return
      publish(nextToggledState(read(), key, seriesKeys, signature))
    },
    solo(key: string, seriesKeys: readonly string[], options: SoloOptions = {}) {
      if (!seriesKeys.includes(key)) return
      const signature = options.signature ?? defaultSignature(seriesKeys)
      publish(nextSoloState(read(), key, seriesKeys, signature, options.fromDoubleClick === true))
    },
    hover(key: string | null, seriesKeys: readonly string[], signature = defaultSignature(seriesKeys)) {
      const current = read()
      const hidden = activeHidden(current, signature)
      const nextHovered = key !== null && seriesKeys.includes(key) && !hidden.has(key) ? key : null
      if (current.signature === signature && current.hovered === nextHovered) return
      publish({ signature, hidden, hovered: nextHovered, restoredFromSolo: null })
    },
    clearHover() {
      const current = read()
      if (current.hovered === null) return
      publish({ ...current, hovered: null })
    },
    showAll(seriesKeys: readonly string[], signature = defaultSignature(seriesKeys)) {
      const current = read()
      if (current.signature === signature && current.hidden.size === 0 && current.hovered === null) return
      publish({ signature, hidden: EMPTY_HIDDEN, hovered: null, restoredFromSolo: null })
    },
  }))
}
