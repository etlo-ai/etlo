import {
  BACKDROP_KINDS,
  COLOR_ROLE_GROUPS,
  GLASS_ROLES,
  colorParts,
  resolveTheme,
  sceneCss,
  themeCssProblems,
  type AdjustedRole,
  type BackdropGradient,
  type ColorRoleGroup,
  type ColorRoleName,
  type FontUse,
  type ResolveOptions,
  type ResolvedFont,
  type ResolvedTheme,
  type ThemeAppearance,
} from '@etlo/theme'
import {
  NEW_TINT,
  SURFACES,
  activeVariant,
  nameProblem,
  type AllColorsShown,
  type Drafting,
  type FindShown,
  type ThemeEditorState,
} from './theme-editor-reducer'

export interface ThemeEditorView {
  name: string
  nameProblem: string | undefined
  copyOf: string | undefined
  isNew: boolean
  variant: ThemeAppearance
  missing: ThemeAppearance | undefined
  seeds: {
    background: string
    accent: string
    ownAccent: boolean
    contrast: number
  }
  handSet: number
  backdrop: BackdropView
  allColors: AllColorsView
  find: FindShown
  fonts: Record<FontUse, ResolvedFont>
  radius: {
    px: number
    set: boolean
  }
  css: { text: string; problems: string[] }
  saving: boolean
  error: string | undefined
}

export type BackdropKind = 'none' | 'image' | 'gradient' | 'scene'

const KINDS_TO_PICK: readonly BackdropKind[] = ['none', 'image', 'gradient']

export interface BackdropView {
  kind: BackdropKind
  kindsOffered: readonly BackdropKind[]
  image: string | undefined
  gradient: BackdropGradient | undefined
  sceneImageCss: string | undefined
  blur: number
  tint: number
  opaqueTo: number | undefined
  problem: string | undefined
}

function glassOpacityPercent(resolved: ResolvedTheme) {
  const glass = resolved.backdrop?.glass
  if (!glass) return 0
  return Math.max(
    ...GLASS_ROLES.map((role) => Math.round((Number.parseInt(glass[role].slice(7, 9), 16) / 255) * 100)),
  )
}

function backdropView(drafting: Drafting, resolved: ResolvedTheme): BackdropView {
  const backdrop = activeVariant(drafting).backdrop
  if (!backdrop) {
    return {
      kind: 'none',
      kindsOffered: KINDS_TO_PICK,
      image: undefined,
      gradient: undefined,
      sceneImageCss: undefined,
      blur: 0,
      tint: NEW_TINT,
      opaqueTo: undefined,
      problem: drafting.imageProblem,
    }
  }
  const kind = BACKDROP_KINDS.find((one) => backdrop[one] !== undefined) ?? 'none'
  const opaque = glassOpacityPercent(resolved)
  return {
    kind,
    kindsOffered: kind === 'scene' ? [...KINDS_TO_PICK, kind] : KINDS_TO_PICK,
    image: backdrop.image ? drafting.images?.[backdrop.image]?.url : undefined,
    gradient: backdrop.gradient,
    sceneImageCss: backdrop.scene === undefined ? undefined : sceneCss(backdrop.scene),
    blur: backdrop.blur,
    tint: backdrop.tint,
    opaqueTo: opaque > backdrop.tint ? opaque : undefined,
    problem: drafting.imageProblem,
  }
}

export interface ColorRow {
  role: ColorRoleName
  value: string
  drawn: string
  handSet: boolean
  translucent: boolean
  adjusted: AdjustedRole | undefined
  found: boolean
}

export interface ColorGroupView {
  id: ColorRoleGroup['id']
  title: string
  rows: ColorRow[]
}

interface AllColorsView extends AllColorsShown {
  groups: ColorGroupView[]
}

function matches(role: ColorRoleName, filter: string) {
  const query = filter.trim().toLowerCase().replaceAll(/\s+/g, '-')
  return role.includes(query)
}

function allColorsOf(drafting: Drafting, resolved: ResolvedTheme): AllColorsView {
  const set = activeVariant(drafting).colors
  const adjusted = new Map(resolved.adjusted.map((adjustment) => [adjustment.role, adjustment]))
  const found = new Set(drafting.find.found?.flatMap((part) => part.roles.map((use) => use.role)))
  const rowOf = (role: ColorRoleName): ColorRow => ({
    role,
    value: set[role] ?? resolved.colors[role],
    drawn: resolved.colors[role],
    handSet: set[role] !== undefined,
    translucent: !SURFACES.has(role),
    adjusted: set[role] === undefined ? undefined : adjusted.get(role),
    found: found.has(role),
  })
  const { allColors } = drafting
  const groups = COLOR_ROLE_GROUPS.map((group) => ({
    id: group.id,
    title: group.title,
    rows: group.roles.filter((role) => matches(role, allColors.filter)).map(rowOf),
  })).filter((group) => group.rows.length > 0)
  return { ...allColors, groups }
}

export function editorView(
  state: ThemeEditorState,
  options: ResolveOptions = {},
): ThemeEditorView | undefined {
  if (state.status === 'closed') return undefined
  const { drafting } = state
  const { draft, variant } = drafting
  const edited = activeVariant(drafting)
  const resolved = resolveTheme(draft, variant, options)
  const missing = (['light', 'dark'] as const).find((appearance) => !draft[appearance])
  return {
    name: drafting.name,
    nameProblem: nameProblem(drafting),
    copyOf: drafting.copyOf,
    isNew: drafting.saveAs === 'new',
    variant,
    missing,
    seeds: {
      background: edited.seeds.background,
      accent: edited.seeds.accent ?? draft.seeds.accent,
      ownAccent: edited.seeds.accent !== undefined,
      contrast: draft.seeds.contrast,
    },
    handSet: Object.keys(edited.colors).length,
    backdrop: backdropView(drafting, resolved),
    allColors: allColorsOf(drafting, resolved),
    find: drafting.find,
    fonts: resolved.fonts,
    radius: { px: resolved.radius, set: draft.radius !== undefined },
    css: { text: drafting.css, problems: draft.css === undefined ? [] : themeCssProblems(draft.css) },
    saving: state.status === 'saving',
    error: drafting.error,
  }
}

function ratio(value: number) {
  return `${Math.floor(value * 10 + 1e-9) / 10} to 1`
}

function movedHow({ picked, drawn }: AdjustedRole) {
  const from = colorParts(picked, { translucent: true })
  const to = colorParts(drawn, { translucent: true })
  if (!from || !to || Math.abs(from.l - to.l) < 0.002) return 'in another hue'
  return to.l < from.l ? 'darker' : 'lighter'
}

export function whyAdjusted(adjusted: AdjustedRole): string {
  const how = `Drawn ${movedHow(adjusted)}`
  if (adjusted.shortOn === undefined) return `${how} to be told apart from ${adjusted.tooCloseTo}.`
  const reach = `${how} to reach ${ratio(adjusted.target)} on ${adjusted.shortOn}`
  if (adjusted.reached >= adjusted.target) return `${reach}.`
  return `${reach}, which no lightness does: it reaches ${ratio(adjusted.reached)}.`
}
