import {
  BLUR_RANGE,
  readTheme,
  resolveTheme,
  themeCssReference,
  themeReference,
  TINT_FLOOR,
  type AdjustedRole,
  type Theme,
  type ThemeAppearance,
  type ThemeBackdrop,
  type ThemeProblem,
  type ThemeVariant,
} from '@etlo/theme'
import { tool } from 'ai'
import { z } from 'zod'

export const THEME_OFFER_LIMIT = 16_384

export interface ThemesInUse {
  appearance: ThemeAppearance
  light: Theme
  dark: Theme
}

const APPEARANCES = ['light', 'dark'] as const

export function readThemesInUse(value: unknown): ThemesInUse {
  const held = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const { appearance } = held
  if (appearance !== 'light' && appearance !== 'dark') {
    throw new Error('The chat\'s themes must say the appearance the app is drawn in: "light" or "dark".')
  }
  const read = (key: ThemeAppearance) => {
    const reading = readTheme(held[key])
    if ('theme' in reading) return reading.theme
    const problems = reading.problems.map((problem) => problem.message).join(' ')
    throw new Error(`The chat's ${key} theme doesn't read as a theme: ${problems}`)
  }
  return { appearance, light: read('light'), dark: read('dark') }
}

type BackdropChange = { kind: 'remove' } | { kind: 'adjust'; blur?: number; tint?: number }

type BackdropChanges = Partial<Record<ThemeAppearance, BackdropChange>>

export type ThemeOffer =
  | {
      proposed: true
      theme: Theme
      adjusted: Partial<Record<ThemeAppearance, AdjustedRole[]>>
      backdropChanges?: BackdropChanges
    }
  | {
      proposed: false
      problems: ThemeProblem[]
    }

const KEEP_BACKDROP_KEYS = new Set(['keep', 'blur', 'tint'])

function readBackdropNumber(
  value: unknown,
  key: string,
  min: number,
  max: number,
  problems: ThemeProblem[],
): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    problems.push({ key, message: `${key}: must be a number between ${min} and ${max}.` })
    return undefined
  }
  return value
}

function extractBackdropChange(
  appearance: ThemeAppearance,
  variant: unknown,
  problems: ThemeProblem[],
): { variant: unknown; change?: BackdropChange } {
  if (!isRecord(variant) || !('backdrop' in variant)) return { variant }
  const { backdrop, ...rest } = variant
  if (backdrop === null) return { variant: rest, change: { kind: 'remove' } }
  if (!isRecord(backdrop) || backdrop.keep !== true) return { variant }
  for (const field of Object.keys(backdrop)) {
    if (!KEEP_BACKDROP_KEYS.has(field)) {
      const key = `${appearance}.backdrop.${field}`
      problems.push({
        key,
        message: `${key}: when keeping the existing backdrop with "keep": true, only "blur" and "tint" may be set.`,
      })
    }
  }
  const blur = readBackdropNumber(
    backdrop.blur,
    `${appearance}.backdrop.blur`,
    BLUR_RANGE.min,
    BLUR_RANGE.max,
    problems,
  )
  const tint = readBackdropNumber(backdrop.tint, `${appearance}.backdrop.tint`, TINT_FLOOR, 100, problems)
  return {
    variant: rest,
    change: {
      kind: 'adjust',
      ...(blur === undefined ? {} : { blur }),
      ...(tint === undefined ? {} : { tint }),
    },
  }
}

function extractBackdropChanges(sent: unknown) {
  if (!isRecord(sent)) {
    return { cleaned: sent, changes: {} as BackdropChanges, problems: [] as ThemeProblem[] }
  }
  const problems: ThemeProblem[] = []
  const changes: BackdropChanges = {}
  const cleaned: Record<string, unknown> = { ...sent }
  for (const appearance of APPEARANCES) {
    if (!(appearance in sent)) continue
    const extracted = extractBackdropChange(appearance, sent[appearance], problems)
    cleaned[appearance] = extracted.variant
    if (extracted.change) changes[appearance] = extracted.change
  }
  return { cleaned, changes, problems }
}

function proposeTheme(sent: unknown): ThemeOffer {
  const size = JSON.stringify(offerLimitedPart(sent) ?? null).length
  if (size > THEME_OFFER_LIMIT) {
    const message = `theme: is ${size} characters as JSON, over the ${THEME_OFFER_LIMIT} a theme may hold. Set fewer color roles by hand and let the seeds work out the rest.`
    return { proposed: false, problems: [{ key: 'theme', message }] }
  }
  const { cleaned, changes, problems: directiveProblems } = extractBackdropChanges(sent)
  if (directiveProblems.length > 0) return { proposed: false, problems: directiveProblems }
  const reading = readTheme(cleaned)
  if ('problems' in reading) return { proposed: false, problems: reading.problems }
  const { theme } = reading
  const images = APPEARANCES.filter((appearance) => theme[appearance]?.backdrop?.image !== undefined)
  if (images.length > 0) {
    const problems = images.map((appearance) => {
      const key = `${appearance}.backdrop.image`
      const message = `${key}: a backdrop image comes only from the user, who picks it in the theme editor. Propose a "gradient" instead, or leave "backdrop" out; the user's own image stays on their theme.`
      return { key, message }
    })
    return { proposed: false, problems }
  }
  const adjusted: Partial<Record<ThemeAppearance, AdjustedRole[]>> = {}
  for (const appearance of APPEARANCES) {
    if (theme[appearance]) adjusted[appearance] = resolveTheme(theme, appearance).adjusted
  }
  return {
    proposed: true,
    theme,
    adjusted,
    ...(Object.keys(changes).length > 0 ? { backdropChanges: changes } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function withoutScene(variant: unknown) {
  if (!isRecord(variant) || !isRecord(variant.backdrop) || typeof variant.backdrop.scene !== 'string') {
    return variant
  }
  const { scene: _scene, ...backdrop } = variant.backdrop
  return { ...variant, backdrop }
}

function offerLimitedPart(sent: unknown) {
  if (!isRecord(sent)) return sent
  const { css, light, dark, ...rest } = sent
  return {
    ...rest,
    ...(typeof css === 'string' ? {} : { css }),
    light: withoutScene(light),
    dark: withoutScene(dark),
  }
}

export function themeTools() {
  return {
    theme_reference: tool({
      description:
        'Load the theme reference: the shape of a theme, every color role with the surfaces it lies on, the fonts and the corner radius a theme can set, how its colors are worked out, and the names theme CSS may rely on with the rules it is held to. Load it before proposing a theme.',
      inputSchema: z.object({}),
      execute: async () => ({ reference: `${themeReference()}\n\n${themeCssReference()}` }),
    }),

    propose_theme: tool({
      description:
        'Propose a theme for the app, as the theme reference describes it. The app draws it at once as a preview on a card in the chat, where the user keeps or undoes it; nothing is saved by this tool. Answers with every problem, each naming its key, or with the color roles adjusted to stay readable.',
      inputSchema: z.object({
        theme: z.looseObject({}).describe('The whole theme, as its file holds it'),
      }),
      execute: async ({ theme }) => proposeTheme(theme),
    }),
  }
}

export const THEME_TOOLS = ['theme_reference', 'propose_theme'] as const satisfies readonly (keyof ReturnType<
  typeof themeTools
>)[]

const THEMES = `Themes:
- Personal app themes (not project-scoped); restyle the app only when asked about the app's look (change widget palette/column colors for chart color requests). Before proposing with propose_theme (previews only, never saves), call read_guide({ topic: "themes" }) and theme_reference.`

export const THEMES_GUIDE = `Themes authoring guide:
- Scope: themes are personal to the user, not project-scoped. Restyle the app only when asked about the app's look (colors, fonts, corners, theme); dashboard/widget/chart color requests change widget palette or column colors, never the app theme.
- Workflow: call theme_reference before your first proposal. propose_theme previews the theme on a chat card for the user to keep or undo — it saves nothing, so never say a theme is applied or saved. On refusal, fix every named key and retry.
- Editing vs new: to tweak the active theme ("warmer accent", "rounder corners"), keep its id and send only that change (keeping a built-in saves a copy). New themes get their own id and name.
- Backdrops: a variant may set backdrop as a gradient or an SVG scene (see theme_reference). Backdrop images come only from the user — never propose one. To preserve an existing image/scene, omit backdrop; set backdrop: null to remove it; set backdrop: { keep: true, blur, tint } to keep it with new blur/tint.
- CSS: use css only for what seeds and roles can't express (hiding a part, uppercase, dotted grid, border). Select only published names from theme_reference, color with role CSS variables, and load nothing (no @import, no url() except data:). The user reviews CSS on the card and can switch it off.
- Hierarchy: prefer seeds, then manual color roles, then css. Make one small change at a time, report any roles adjusted for readability, and ask how it looks.`

type SceneAsTold =
  `(an SVG scene of ${number} KB, not shown: leave "backdrop" out to keep it, set "backdrop": null to remove it, or set "backdrop": {"keep": true, "blur", "tint"} to adjust it)`

type VariantAsTold = Omit<ThemeVariant, 'backdrop'> & {
  backdrop?: Omit<ThemeBackdrop, 'scene'> & { scene?: SceneAsTold }
}

type ThemeAsTold = Omit<Theme, ThemeAppearance> & Partial<Record<ThemeAppearance, VariantAsTold>>

function sceneAsTold(scene: string): SceneAsTold {
  const kilobytes = Math.ceil(new TextEncoder().encode(scene).length / 1024)
  return `(an SVG scene of ${kilobytes} KB, not shown: leave "backdrop" out to keep it, set "backdrop": null to remove it, or set "backdrop": {"keep": true, "blur", "tint"} to adjust it)`
}

function variantAsTold({ backdrop, ...variant }: ThemeVariant): VariantAsTold {
  if (backdrop === undefined) return variant
  const { scene, ...rest } = backdrop
  return { ...variant, backdrop: scene === undefined ? rest : { ...rest, scene: sceneAsTold(scene) } }
}

function themeAsTold({ light, dark, ...theme }: Theme): ThemeAsTold {
  return {
    ...theme,
    ...(light === undefined ? {} : { light: variantAsTold(light) }),
    ...(dark === undefined ? {} : { dark: variantAsTold(dark) }),
  }
}

function themesLine({ appearance, light: lightTheme, dark: darkTheme }: ThemesInUse) {
  const light = themeAsTold(lightTheme)
  const dark = themeAsTold(darkTheme)
  const drawn = appearance === 'light' ? light : dark
  const other = appearance === 'light' ? dark : light
  const otherAppearance = appearance === 'light' ? 'dark' : 'light'
  const now = `The app is drawn ${appearance}, in the theme "${drawn.name}"`
  if (drawn.id === other.id) {
    return `${now}, its theme for both appearances: ${JSON.stringify(drawn)}`
  }
  return `${now}: ${JSON.stringify(drawn)}\nIts ${otherAppearance} theme is "${other.name}": ${JSON.stringify(other)}`
}

export function themesInstructions(themes: ThemesInUse) {
  return `${THEMES}\n\n${themesLine(themes)}`
}
