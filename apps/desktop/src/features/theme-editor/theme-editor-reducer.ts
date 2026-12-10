import {
  BLUR_RANGE,
  BUILT_IN_THEMES,
  COLOR_ROLES,
  GRADIENT_STOPS,
  RADIUS_RANGE,
  TINT_FLOOR,
  backdropImageName,
  backdropImageProblem,
  backdropImageType,
  colorParts,
  isFontName,
  isThemeId,
  themeCssProblems,
  withVariant,
  type BackdropGradient,
  type ColorRoleName,
  type FontUse,
  type Theme,
  type ThemeAppearance,
  type ThemeBackdrop,
} from '@etlo/theme'
import type { PreviewedTheme } from '~shared/theme-choices'
import type { FoundPart } from './find-color'

export interface ExistingThemes {
  themes: readonly Theme[]
  folders: readonly string[]
}

export interface Drafting {
  draft: Theme
  name: string
  saveAs: 'own' | 'new'
  copyOf: string | undefined
  variant: ThemeAppearance
  from: string
  drawn: DrawnIds
  existing: ExistingThemes
  error: string | undefined
  images?: Record<string, PickedImage>
  imageProblem?: string
  allColors: AllColorsShown
  css: string
  find: FindShown
}

export interface FindShown {
  picking: boolean
  found: readonly FoundPart[] | undefined
}

interface PickedImage {
  bytes: Uint8Array
  url: string
}

export interface AllColorsShown {
  open: boolean
  filter: string
}

export type ThemeEditorState =
  | { status: 'closed' }
  | { status: 'editing'; drafting: Drafting }
  | {
      status: 'saving'
      drafting: Drafting
      saving: Theme
      picks: ThemeAppearance[]
      images: Record<string, Uint8Array>
    }

export type DrawnIds = Record<ThemeAppearance, string>

type ColorSeed = 'background' | 'accent'

type LookEvent =
  | { type: 'seed-set'; seed: ColorSeed; color: string }
  | { type: 'contrast-set'; contrast: number }
  | { type: 'own-accent-set'; own: boolean }
  | { type: 'hand-set-dropped' }
  | { type: 'color-set'; role: ColorRoleName; color: string }
  | { type: 'color-reset'; role: ColorRoleName }
  | { type: 'font-set'; use: FontUse; name: string | undefined }
  | { type: 'radius-set'; px: number | undefined }

type BackdropEvent =
  | { type: 'backdrop-image-picked'; bytes: Uint8Array; url: string }
  | { type: 'backdrop-gradient-chosen' }
  | { type: 'backdrop-removed' }
  | { type: 'backdrop-blur-set'; blur: number }
  | { type: 'backdrop-tint-set'; tint: number }
  | { type: 'gradient-angle-set'; angle: number }
  | { type: 'gradient-stop-set'; index: number; color?: string; at?: number }
  | { type: 'gradient-stop-added' }
  | { type: 'gradient-stop-removed'; index: number }

type DraftEvent =
  | BackdropEvent
  | { type: 'css-edited'; css: string }
  | { type: 'named'; name: string }
  | { type: 'variant-shown'; variant: ThemeAppearance }
  | { type: 'variant-added'; variant: ThemeAppearance }
  | LookEvent

type AllColorsEvent =
  | { type: 'all-colors-opened' }
  | { type: 'all-colors-closed' }
  | { type: 'colors-filtered'; query: string }

type FindEvent =
  | { type: 'find-started' }
  | { type: 'find-stopped' }
  | { type: 'color-found'; found: readonly FoundPart[] }

export type ThemeEditorEvent =
  | {
      type: 'edit-asked'
      theme: Theme
      appearance: ThemeAppearance
      drawn: DrawnIds
      existing: ExistingThemes
    }
  | {
      type: 'new-asked'
      from: Theme
      appearance: ThemeAppearance
      drawn: DrawnIds
      existing: ExistingThemes
    }
  | DraftEvent
  | AllColorsEvent
  | FindEvent
  | { type: 'save-asked' }
  | { type: 'saved' }
  | { type: 'save-failed'; message: string }
  | { type: 'cancelled' }
  | { type: 'escape-pressed' }

export const CLOSED: ThemeEditorState = { status: 'closed' }

export const SURFACES = new Set<string>(
  COLOR_ROLES.filter((role) => role.kind === 'surface').map((role) => role.name),
)

const NAME_LENGTH = 80
const ID_LENGTH = 64
const NEW_NAME = 'New theme'

function firstFree(stem: string, taken: readonly string[], join: string) {
  const held = new Set(taken.map((name) => name.toLowerCase()))
  for (let count = 1; ; count++) {
    const suffix = count === 1 ? '' : `${join}${count}`
    const candidate = `${stem.slice(0, NAME_LENGTH - suffix.length).trimEnd()}${suffix}`
    if (!held.has(candidate.toLowerCase())) return candidate
  }
}

function freeName(stem: string, existing: ExistingThemes) {
  return firstFree(
    stem,
    existing.themes.map((theme) => theme.name),
    ' ',
  )
}

function freeId(name: string, existing: ExistingThemes) {
  const slug = name
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-|-$/g, '')
    .slice(0, ID_LENGTH - 4)
    .replace(/-$/, '')
  const stem = isThemeId(slug) ? slug : 'my-theme'
  return firstFree(stem, [...existing.folders, ...BUILT_IN_THEMES.map((theme) => theme.id)], '-')
}

function firstVariant(theme: Theme, appearance: ThemeAppearance): ThemeAppearance {
  if (theme[appearance]) return appearance
  return appearance === 'light' ? 'dark' : 'light'
}

function opened(
  draft: Theme,
  event: Extract<ThemeEditorEvent, { type: 'edit-asked' | 'new-asked' }>,
  how: Pick<Drafting, 'name' | 'saveAs' | 'copyOf'>,
): ThemeEditorState {
  const { appearance, drawn, existing } = event
  const from = event.type === 'edit-asked' ? event.theme.id : event.from.id
  const variant = firstVariant(draft, appearance)
  const allColors = { open: false, filter: '' }
  const css = draft.css ?? ''
  const find = { picking: false, found: undefined }
  return {
    status: 'editing',
    drafting: { draft, variant, from, drawn, existing, error: undefined, allColors, css, find, ...how },
  }
}

function editAsked(event: Extract<ThemeEditorEvent, { type: 'edit-asked' }>): ThemeEditorState {
  const { theme, existing } = event
  const builtIn = BUILT_IN_THEMES.some((candidate) => candidate.id === theme.id)
  if (!builtIn) return opened(theme, event, { name: theme.name, saveAs: 'own', copyOf: undefined })
  const name = freeName(`${theme.name} copy`, existing)
  return opened(theme, event, { name, saveAs: 'new', copyOf: theme.name })
}

function newAsked(event: Extract<ThemeEditorEvent, { type: 'new-asked' }>): ThemeEditorState {
  const { from, appearance, existing } = event
  const { version, workingOut, id } = from
  const accent = from[appearance]?.seeds.accent ?? from.seeds.accent
  const seeded: Theme = { version, workingOut, id, name: NEW_NAME, seeds: { ...from.seeds, accent } }
  for (const variant of ['light', 'dark'] as const) {
    const held = from[variant]
    if (held) seeded[variant] = { seeds: { background: held.seeds.background }, colors: {} }
  }
  const other = appearance === 'light' ? 'dark' : 'light'
  const draft = withVariant(withVariant(seeded, appearance), other)
  return opened(draft, event, { name: freeName(NEW_NAME, existing), saveAs: 'new', copyOf: undefined })
}

export function activeVariant(drafting: Drafting): NonNullable<Theme['light']> {
  const variant = drafting.draft[drafting.variant]
  if (!variant) throw new Error(`Theme draft is missing its ${drafting.variant} variant`)
  return variant
}

function changeVariant(
  state: Drafting,
  change: (variant: NonNullable<Theme['light']>) => Theme['light'],
): Theme {
  return { ...state.draft, [state.variant]: change(activeVariant(state)) }
}

function withFont(draft: Theme, use: FontUse, name: string | undefined): Theme {
  const { fonts, ...rest } = draft
  const { [use]: _replaced, ...others } = fonts ?? {}
  const next = name === undefined ? others : { ...others, [use]: name }
  return Object.keys(next).length > 0 ? { ...rest, fonts: next } : rest
}

function withRadius(draft: Theme, radius: number | undefined): Theme {
  const { radius: _replaced, ...rest } = draft
  if (radius === undefined) return rest
  return { ...rest, radius: Math.min(RADIUS_RANGE.max, Math.max(RADIUS_RANGE.min, radius)) }
}

function draftAfter(state: Drafting, event: LookEvent): Theme {
  const { draft } = state
  switch (event.type) {
    case 'seed-set': {
      const ownAccent = activeVariant(state).seeds.accent !== undefined
      if (event.seed === 'accent' && !ownAccent) {
        return { ...draft, seeds: { ...draft.seeds, accent: event.color } }
      }
      return changeVariant(state, (variant) => ({
        ...variant,
        seeds: { ...variant.seeds, [event.seed]: event.color },
      }))
    }
    case 'contrast-set': {
      const contrast = Math.min(100, Math.max(0, Math.round(event.contrast)))
      return { ...draft, seeds: { ...draft.seeds, contrast } }
    }
    case 'own-accent-set':
      return changeVariant(state, (variant) => ({
        ...variant,
        seeds: { background: variant.seeds.background, accent: event.own ? draft.seeds.accent : undefined },
      }))
    case 'hand-set-dropped':
      return changeVariant(state, (variant) => ({ ...variant, colors: {} }))
    case 'color-set':
      if (!colorParts(event.color, { translucent: !SURFACES.has(event.role) })) return draft
      return changeVariant(state, (variant) => ({
        ...variant,
        colors: { ...variant.colors, [event.role]: event.color },
      }))
    case 'color-reset':
      return changeVariant(state, (variant) => {
        const { [event.role]: _reset, ...kept } = variant.colors
        return { ...variant, colors: kept }
      })
    case 'font-set':
      if (event.name !== undefined && !isFontName(event.name)) return draft
      return withFont(draft, event.use, event.name)
    case 'radius-set':
      return withRadius(draft, event.px)
  }
}

export function nameProblem(state: Drafting): string | undefined {
  const name = state.name.trim()
  if (name === '') return 'Give the theme a name.'
  if (name.length > NAME_LENGTH) return `Keep the name to ${NAME_LENGTH} characters.`
  const own = state.saveAs === 'own' ? state.draft.id : undefined
  const holder = state.existing.themes.find(
    (theme) => theme.id !== own && theme.name.toLowerCase() === name.toLowerCase(),
  )
  return holder ? `A theme is already called ${holder.name}. Give this one a name of its own.` : undefined
}

function toSave(drafting: Drafting): Theme {
  const name = drafting.name.trim()
  const id = drafting.saveAs === 'own' ? drafting.draft.id : freeId(name, drafting.existing)
  return { ...drafting.draft, id, name }
}

function picksOf(drafting: Drafting, saved: Theme): ThemeAppearance[] {
  return (['light', 'dark'] as const).filter(
    (appearance) =>
      saved[appearance] && (appearance === drafting.variant || drafting.drawn[appearance] === drafting.from),
  )
}

function imagesOf(drafting: Drafting, saved: Theme): Record<string, Uint8Array> {
  const named = [saved.light?.backdrop?.image, saved.dark?.backdrop?.image]
  return Object.fromEntries(
    Object.entries(drafting.images ?? {})
      .filter(([name]) => named.includes(name))
      .map(([name, image]) => [name, image.bytes]),
  )
}

function draftingAfter(drafting: Drafting, event: DraftEvent): Drafting {
  switch (event.type) {
    case 'named':
      return { ...drafting, name: event.name, error: undefined }
    case 'variant-shown':
      return drafting.draft[event.variant] ? { ...drafting, variant: event.variant } : drafting
    case 'variant-added': {
      const draft = withVariant(drafting.draft, event.variant)
      return { ...drafting, draft, variant: event.variant, error: undefined }
    }
    case 'css-edited': {
      const { css: _replaced, ...rest } = drafting.draft
      const draft = event.css.trim() === '' ? rest : { ...rest, css: event.css }
      return { ...drafting, draft, css: event.css, error: undefined }
    }
    case 'seed-set':
    case 'contrast-set':
    case 'own-accent-set':
    case 'hand-set-dropped':
    case 'color-set':
    case 'color-reset':
    case 'font-set':
    case 'radius-set':
      return { ...drafting, draft: draftAfter(drafting, event), error: undefined }
    case 'backdrop-image-picked':
    case 'backdrop-gradient-chosen':
    case 'backdrop-removed':
    case 'backdrop-blur-set':
    case 'backdrop-tint-set':
    case 'gradient-angle-set':
    case 'gradient-stop-set':
    case 'gradient-stop-added':
    case 'gradient-stop-removed':
      return backdropAfter(drafting, event)
  }
}

export const NEW_TINT = 75
const PHOTO_BLUR = 16

const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))

function withBackdrop(
  drafting: Drafting,
  backdrop: ThemeBackdrop | undefined,
  more: Partial<Drafting> = {},
): Drafting {
  const variant = activeVariant(drafting)
  return {
    ...drafting,
    draft: { ...drafting.draft, [drafting.variant]: { ...variant, backdrop } },
    error: undefined,
    imageProblem: undefined,
    ...more,
  }
}

function pickBackdropImage(
  drafting: Drafting,
  event: Extract<BackdropEvent, { type: 'backdrop-image-picked' }>,
): Drafting {
  const type = backdropImageType(event.bytes)
  const name = type && backdropImageName(drafting.variant, type)
  if (!name) {
    return {
      ...drafting,
      imageProblem: 'That file is not a JPEG, PNG or WebP picture. Pick a picture of one of those kinds.',
    }
  }
  const problem = backdropImageProblem(name, event.bytes)
  if (problem) return { ...drafting, imageProblem: problem }
  const held = activeVariant(drafting).backdrop
  const images = { ...drafting.images, [name]: { bytes: event.bytes, url: event.url } }
  const kept = held?.image === undefined ? { blur: PHOTO_BLUR, tint: held?.tint ?? NEW_TINT } : held
  return withBackdrop(drafting, { image: name, blur: kept.blur, tint: kept.tint }, { images })
}

function addGradientStop(held: BackdropGradient): BackdropGradient {
  if (held.stops.length >= GRADIENT_STOPS.max) return held
  const last = held.stops.at(-1)
  const before = held.stops.at(-2)
  if (!last || !before) return held
  const added = { color: last.color, at: Math.round((before.at + last.at) / 2) }
  return { ...held, stops: [...held.stops.slice(0, -1), added, last] }
}

function backdropAfter(drafting: Drafting, event: BackdropEvent): Drafting {
  const variant = activeVariant(drafting)
  const held = variant.backdrop
  const gradient = (change: (gradient: BackdropGradient) => BackdropGradient) =>
    held?.gradient ? withBackdrop(drafting, { ...held, gradient: change(held.gradient) }) : drafting
  switch (event.type) {
    case 'backdrop-image-picked':
      return pickBackdropImage(drafting, event)
    case 'backdrop-gradient-chosen': {
      const accent = variant.seeds.accent ?? drafting.draft.seeds.accent
      const stops = [
        { color: variant.seeds.background, at: 0 },
        { color: accent, at: 100 },
      ]
      return withBackdrop(drafting, {
        gradient: { angle: 135, stops },
        blur: 0,
        tint: held?.tint ?? NEW_TINT,
      })
    }
    case 'backdrop-removed':
      return withBackdrop(drafting, undefined)
    case 'backdrop-blur-set':
      return held
        ? withBackdrop(drafting, {
            ...held,
            blur: clamp(Math.round(event.blur), BLUR_RANGE.min, BLUR_RANGE.max),
          })
        : drafting
    case 'backdrop-tint-set':
      return held
        ? withBackdrop(drafting, { ...held, tint: clamp(Math.round(event.tint), TINT_FLOOR, 100) })
        : drafting
    case 'gradient-angle-set':
      return gradient((current) => ({ ...current, angle: clamp(Math.round(event.angle), 0, 360) }))
    case 'gradient-stop-set':
      return gradient((current) => ({ ...current, stops: inOrder(current.stops, event) }))
    case 'gradient-stop-added':
      return gradient(addGradientStop)
    case 'gradient-stop-removed':
      return gradient((current) =>
        current.stops.length <= GRADIENT_STOPS.min
          ? current
          : { ...current, stops: current.stops.filter((_, index) => index !== event.index) },
      )
  }
}

function inOrder(
  stops: BackdropGradient['stops'],
  event: Extract<BackdropEvent, { type: 'gradient-stop-set' }>,
): BackdropGradient['stops'] {
  const stop = stops[event.index]
  if (!stop) return stops
  const low = stops[event.index - 1]?.at ?? 0
  const high = stops[event.index + 1]?.at ?? 100
  const at = event.at === undefined ? stop.at : clamp(Math.round(event.at), low, high)
  return stops.map((held, index) => (index === event.index ? { color: event.color ?? held.color, at } : held))
}

function allColorsShown(shown: AllColorsShown, event: AllColorsEvent): AllColorsShown {
  switch (event.type) {
    case 'all-colors-opened':
      return { ...shown, open: true }
    case 'all-colors-closed':
      return { ...shown, open: false }
    case 'colors-filtered':
      return { ...shown, filter: event.query }
  }
}

function findAfter(drafting: Drafting, event: FindEvent): Drafting {
  switch (event.type) {
    case 'find-started':
      return { ...drafting, find: { ...drafting.find, picking: true } }
    case 'find-stopped':
      return { ...drafting, find: { ...drafting.find, picking: false } }
    case 'color-found':
      return {
        ...drafting,
        find: { ...drafting.find, found: event.found },
        allColors: { open: true, filter: '' },
      }
  }
}

function saveAsked(state: Exclude<ThemeEditorState, { status: 'closed' }>): ThemeEditorState {
  const { drafting } = state
  if (state.status === 'saving' || nameProblem(drafting)) return state
  if (drafting.draft.css !== undefined && themeCssProblems(drafting.draft.css).length > 0) return state
  const saving = toSave(drafting)
  return {
    status: 'saving',
    drafting: { ...drafting, error: undefined },
    saving,
    picks: picksOf(drafting, saving),
    images: imagesOf(drafting, saving),
  }
}

export function themeEditorReducer(state: ThemeEditorState, event: ThemeEditorEvent): ThemeEditorState {
  if (event.type === 'edit-asked') return editAsked(event)
  if (event.type === 'new-asked') return newAsked(event)
  if (state.status === 'closed') return state
  const { drafting } = state
  switch (event.type) {
    case 'cancelled':
      return CLOSED
    case 'escape-pressed':
      return drafting.find.picking
        ? { ...state, drafting: findAfter(drafting, { type: 'find-stopped' }) }
        : CLOSED
    case 'find-started':
    case 'find-stopped':
    case 'color-found':
      return { ...state, drafting: findAfter(drafting, event) }
    case 'saved':
      return state.status === 'saving' ? CLOSED : state
    case 'save-failed':
      return state.status === 'saving'
        ? { status: 'editing', drafting: { ...drafting, error: event.message } }
        : state
    case 'all-colors-opened':
    case 'all-colors-closed':
    case 'colors-filtered':
      return { ...state, drafting: { ...drafting, allColors: allColorsShown(drafting.allColors, event) } }
    case 'save-asked':
      return saveAsked(state)
    case 'named':
    case 'variant-shown':
    case 'variant-added':
    case 'css-edited':
    case 'seed-set':
    case 'contrast-set':
    case 'own-accent-set':
    case 'hand-set-dropped':
    case 'backdrop-image-picked':
    case 'backdrop-gradient-chosen':
    case 'backdrop-removed':
    case 'backdrop-blur-set':
    case 'backdrop-tint-set':
    case 'gradient-angle-set':
    case 'gradient-stop-set':
    case 'gradient-stop-added':
    case 'gradient-stop-removed':
    case 'color-set':
    case 'color-reset':
    case 'font-set':
    case 'radius-set':
      return state.status === 'saving'
        ? state
        : { status: 'editing', drafting: draftingAfter(drafting, event) }
  }
}

export function previewOf(state: ThemeEditorState): PreviewedTheme | undefined {
  if (state.status === 'closed') return undefined
  const images = Object.entries(state.drafting.images ?? {}).map(([name, image]) => [name, image.url])
  return {
    theme: state.drafting.draft,
    appearance: state.drafting.variant,
    ...(images.length > 0 ? { images: Object.fromEntries(images) } : {}),
  }
}
