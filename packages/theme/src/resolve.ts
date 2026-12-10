import { GLASS_ROLES, type GlassRole, type ResolvedBackdrop } from './backdrop'
import {
  contrastBetweenLuminances,
  difference,
  drawnOn,
  fromRgb,
  hueAxes,
  luminance,
  parseColor,
  rgbPairWithAxes,
  rgbToHex,
  toHex,
  toRgb,
  wcagContrastRatio,
  type Color,
  type Rgb,
} from './color'
import { STOCK_FONTS, resolveFont, type FontInstalled, type FontUse, type ResolvedFont } from './font'
import {
  PALETTES,
  cardSurfaceOf,
  extraSeriesLightnessForCard,
  paletteColorsForCard,
  type PaletteId,
} from './palettes'
import { STOCK_RADIUS, radiusCss } from './radius'
import {
  CONTRAST,
  DEFAULT_CONTRAST,
  STATUS_CHROMA,
  STATUS_HUE_GAP,
  TOLD_APART,
  contrastTarget,
  type ColorRole,
  type DrawnRole,
  type Seeds,
  type ThemeAppearance,
} from './role'
import { COLOR_ROLES, type ColorRoleName } from './roles'
import { isLightRgb } from './seeded'
import { solve } from './solver'
import type { Theme, ThemeVariant } from './theme'

export interface AdjustedRole {
  role: ColorRoleName
  picked: string
  drawn: string
  target: number
  reached: number
  shortOn: ColorRoleName | undefined
  tooCloseTo: ColorRoleName | undefined
}

export interface ResolvedTheme {
  colors: Record<ColorRoleName, string>
  adjusted: AdjustedRole[]
  fonts: Record<FontUse, ResolvedFont>
  radius: number
  backdrop: ResolvedBackdrop | undefined
}

export interface ResolveOptions {
  installed?: FontInstalled
  moreContrast?: boolean
}

const MORE_CONTRAST = 50

interface Picked {
  text: string
  color: Color
  rgb: Rgb
}

const parsedStockColors = new Map<string, { color: Color; clipped: Rgb; mapped: Rgb; same: boolean }>()

function stockColorOf(role: ColorRole, appearance: ThemeAppearance) {
  const text = role.stock[appearance]
  const cached = parsedStockColors.get(text)
  if (cached) return cached
  const color = colorOf(role.name, text)
  const { clipped, mapped } = rgbPairWithAxes(color.l, color.c, hueAxes(color.h))
  const same =
    mapped === clipped || (mapped[0] === clipped[0] && mapped[1] === clipped[1] && mapped[2] === clipped[2])
  const entry = { color, clipped, mapped, same }
  parsedStockColors.set(text, entry)
  return entry
}

function pickGivenColor(
  role: ColorRole,
  appearance: ThemeAppearance,
  text: string,
  asHex: (color: Color, rgb?: Rgb) => Picked,
): Picked {
  if (text === role.stock[appearance]) {
    const entry = stockColorOf(role, appearance)
    if (entry.same) return { text, color: entry.color, rgb: entry.mapped }
    return { text, color: { ...fromRgb(entry.clipped), alpha: entry.color.alpha }, rgb: entry.clipped }
  }
  const color = colorOf(role.name, text)
  const { clipped, mapped } = rgbPairWithAxes(color.l, color.c, hueAxes(color.h))
  const same =
    mapped === clipped || (mapped[0] === clipped[0] && mapped[1] === clipped[1] && mapped[2] === clipped[2])
  return same ? { text, color, rgb: mapped } : asHex(color, mapped)
}

interface DrawnEntry {
  color: Color
  rgb: Rgb
}

function asHexColor(color: Color, rgb = toRgb(color)): Picked {
  const alpha = Math.round(color.alpha * 255) / 255
  return { text: rgbToHex(rgb, alpha), color: { ...color, alpha }, rgb }
}

function candidateAfterTurn(
  given: Picked,
  turned: { color: Color; from: ColorRoleName | undefined } | undefined,
) {
  if (!turned) return { color: given.color, rgb: given.rgb, text: undefined }
  const rgb = toRgb(turned.color)
  const text = rgbToHex(rgb, turned.color.alpha)
  const color = { ...fromRgb(rgb), alpha: Math.round(turned.color.alpha * 255) / 255 }
  return { color, rgb, text }
}

function resolveBackdrop(
  backdrop: ThemeVariant['backdrop'],
  glass: Map<string, number> | undefined,
  surfaces: Map<string, Picked>,
): ResolvedBackdrop | undefined {
  if (!backdrop || !glass) return undefined
  return {
    ...(backdrop.image === undefined ? {} : { image: backdrop.image }),
    ...(backdrop.gradient === undefined ? {} : { gradient: backdrop.gradient }),
    ...(backdrop.scene === undefined ? {} : { scene: backdrop.scene }),
    blur: backdrop.blur,
    tint: backdrop.tint,
    glass: Object.fromEntries(
      GLASS_ROLES.map((name) => [
        name,
        rgbToHex(surfaceOf(surfaces, name, 'backdrop').rgb, glass.get(name) ?? 1),
      ]),
    ) as Record<GlassRole, string>,
  }
}

function resolveDrawnRole(
  role: Extract<(typeof COLOR_ROLES)[number], DrawnRole>,
  context: {
    surfaces: Map<string, Picked>
    glass: Map<string, number> | undefined
    contrast: number
    drawn: Map<string, DrawnEntry>
    earlier: (name: string) => Color
    pick: (role: ColorRole, on: readonly Color[]) => Picked
  },
): { text: string; adjustment?: AdjustedRole } {
  const { surfaces, glass, contrast, drawn, earlier, pick } = context
  const onPicked = surfacesOf(role, surfaces)
  const given = pick(
    role,
    onPicked.map((surface) => surface.color),
  )
  const turned = turnApart(role, given.color, earlier)
  const candidate = candidateAfterTurn(given, turned)
  const target = contrastTarget(role.contrast, contrast)
  const measured = measuredOn(role, onPicked, glass)
  const solved = fit(role, candidate.color, candidate.rgb, measured, target, drawn)
  drawn.set(
    role.name,
    solved
      ? { color: { ...fromRgb(solved.rgb), alpha: solved.color.alpha }, rgb: solved.rgb }
      : { color: candidate.color, rgb: candidate.rgb },
  )
  const drawnText = solved?.drawn ?? candidate.text
  if (drawnText === undefined) return { text: given.text }
  return {
    text: drawnText,
    adjustment: {
      role: role.name,
      picked: given.text,
      drawn: drawnText,
      target,
      reached: solved?.reached ?? lowestOn(candidate.rgb, candidate.color.alpha, measured),
      shortOn: shortestOn(role, given.rgb, given.color.alpha, onPicked, target, glass),
      tooCloseTo: solved?.tooCloseTo ?? turned?.from,
    },
  }
}

function surfaceRolesOf(pick: (role: ColorRole, on: readonly Color[]) => Picked) {
  const surfaces = new Map<string, Picked>()
  for (const role of COLOR_ROLES) {
    if (role.kind === 'surface') surfaces.set(role.name, pick(role, []))
  }
  return surfaces
}

function effectiveContrast(theme: Theme, variant: ThemeVariant | undefined, options: ResolveOptions) {
  const picked = variant ? theme.seeds.contrast : DEFAULT_CONTRAST
  return options.moreContrast ? Math.min(100, picked + MORE_CONTRAST) : picked
}

export function resolveTheme(
  theme: Theme,
  appearance: ThemeAppearance,
  options: ResolveOptions = {},
): ResolvedTheme {
  const variant = theme[appearance]
  const contrast = effectiveContrast(theme, variant, options)
  const seeds = variant && seedsOf(theme, variant, contrast)
  const drawn = new Map<string, DrawnEntry>()
  const earlier = (name: string) => {
    const entry = drawn.get(name)
    if (!entry) {
      throw new Error(`The color role ${name} has no drawn color yet: name a text or mark role above.`)
    }
    return entry.color
  }
  const pick = (role: ColorRole, on: readonly Color[]): Picked => {
    const set = variant ? variant.colors[role.name as ColorRoleName] : role.stock[appearance]
    if (set === undefined && seeds) {
      return asHexColor(role.fromSeeds({ seeds, on, stock: stockColorOf(role, appearance).color, earlier }))
    }
    return pickGivenColor(role, appearance, set ?? role.stock[appearance], asHexColor)
  }

  const surfaces = surfaceRolesOf(pick)
  const backdrop = variant?.backdrop
  const glass = backdrop && glassOf(backdrop.tint, surfaces, contrast)

  const colors: Partial<Record<ColorRoleName, string>> = {}
  const adjusted: AdjustedRole[] = []
  const roleContext = { surfaces, glass, contrast, drawn, earlier, pick }
  for (const role of COLOR_ROLES) {
    if (role.kind === 'surface') {
      colors[role.name] = surfaceOf(surfaces, role.name, role.name).text
      continue
    }
    const resolved = resolveDrawnRole(role, roleContext)
    colors[role.name] = resolved.text
    if (resolved.adjustment) adjusted.push(resolved.adjustment)
  }
  return {
    colors: colors as Record<ColorRoleName, string>,
    adjusted,
    fonts: resolvedFonts(theme, options.installed),
    radius: theme.radius ?? STOCK_RADIUS,
    backdrop: resolveBackdrop(backdrop, glass, surfaces),
  }
}

function resolvedFonts(theme: Theme, installed: FontInstalled | undefined): Record<FontUse, ResolvedFont> {
  const face = resolveFont(theme.fonts?.interface, STOCK_FONTS.interface, installed)
  return {
    interface: face,
    code: resolveFont(theme.fonts?.code, STOCK_FONTS.code, installed),
    heading: resolveFont(theme.fonts?.heading, face.family, installed),
  }
}

const BLACK: Rgb = [0, 0, 0]
const WHITE: Rgb = [255, 255, 255]

const GLASS_ROOM = 1.03

function glassStepPasses(rgb: Rgb, step: number, dark: number, light: number) {
  const alpha = step / 255
  if (dark > 0 && contrastBetweenLuminances(0, luminance(drawnOn(rgb, alpha, BLACK))) < dark) return false
  if (light > 0 && contrastBetweenLuminances(1, luminance(drawnOn(rgb, alpha, WHITE))) < light) return false
  return true
}

function highestGlassTargets(surfaces: Map<string, Picked>, contrast: number) {
  const bySurface = new Map<string, { dark: number; light: number }>()
  for (const role of COLOR_ROLES) {
    if (role.kind === 'surface' || role.contrast <= CONTRAST.asPicked) continue
    const firstOn = role.on[0]
    if (!firstOn) continue
    const dark = isLightRgb(surfaceOf(surfaces, firstOn, role.name).rgb)
    const target = contrastTarget(role.contrast, contrast) * GLASS_ROOM
    for (const name of role.on) {
      if (!(GLASS_ROLES as readonly string[]).includes(name)) continue
      const held = bySurface.get(name) ?? { dark: 0, light: 0 }
      if (dark) held.dark = Math.max(held.dark, target)
      else held.light = Math.max(held.light, target)
      bySurface.set(name, held)
    }
  }
  return bySurface
}

function minimumGlassAlpha(rgb: Rgb, startStep: number, dark: number, light: number) {
  if ((dark === 0 && light === 0) || glassStepPasses(rgb, startStep, dark, light)) return startStep / 255
  let low = startStep + 1
  let high = 255
  while (low < high) {
    const mid = (low + high) >>> 1
    if (glassStepPasses(rgb, mid, dark, light)) high = mid
    else low = mid + 1
  }
  return low / 255
}

function glassOf(tint: number, surfaces: Map<string, Picked>, contrast: number): Map<string, number> {
  const targets = highestGlassTargets(surfaces, contrast)
  const glass = new Map<string, number>()
  const startStep = Math.round((tint / 100) * 255)
  for (const name of GLASS_ROLES) {
    const { rgb } = surfaceOf(surfaces, name, 'backdrop')
    const { dark, light } = targets.get(name) ?? { dark: 0, light: 0 }
    glass.set(name, minimumGlassAlpha(rgb, startStep, dark, light))
  }
  return glass
}

function measuredOn(role: DrawnRole, on: readonly Picked[], glass: Map<string, number> | undefined): Rgb[] {
  const result: Rgb[] = []
  for (const [index, surface] of on.entries()) {
    const { rgb } = surface
    result.push(rgb)
    const name = role.on[index]
    const alpha = name === undefined ? undefined : glass?.get(name)
    if (alpha !== undefined) {
      result.push(drawnOn(rgb, alpha, BLACK), drawnOn(rgb, alpha, WHITE))
    }
  }
  return result
}

function fit(
  role: DrawnRole,
  picked: Color,
  pickedRgb: Rgb,
  surfaces: readonly Rgb[],
  target: number,
  drawn: Map<string, { color: Color; rgb: Rgb }>,
) {
  const firstSurface = surfaces[0]
  const overFirst = (rgb: Rgb, alpha: number) => (firstSurface ? drawnOn(rgb, alpha, firstSurface) : rgb)
  const readable = solve(picked, { surfaces, target, neighbours: [], apart: TOLD_APART })
  if (!role.apartFrom || role.apartFrom.length === 0) {
    return readable && { ...readable, tooCloseTo: undefined }
  }
  const neighbours = role.apartFrom.map((name) => {
    const entry = drawn.get(name)
    if (entry === undefined) {
      throw new Error(`The color role ${role.name} is kept apart from ${name}, which is not a row above it.`)
    }
    return { name: name as ColorRoleName, drawn: overFirst(entry.rgb, entry.color.alpha) }
  })
  const reads = readable ? overFirst(readable.rgb, readable.color.alpha) : overFirst(pickedRgb, picked.alpha)
  const tooClose = neighbours.find((neighbour) => difference(reads, neighbour.drawn) < TOLD_APART)
  if (!tooClose) return readable && { ...readable, tooCloseTo: undefined }
  const apart = solve(picked, {
    surfaces,
    target,
    neighbours: neighbours.map((neighbour) => neighbour.drawn),
    apart: TOLD_APART,
  })
  return apart && { ...apart, tooCloseTo: tooClose.name }
}

function turnApart(role: DrawnRole, color: Color, earlier: (name: string) => Color) {
  if (!role.hueApartFrom) return undefined
  const others = role.hueApartFrom.map((name) => ({ name: name as ColorRoleName, hue: earlier(name).h }))
  const chroma = Math.max(color.c, STATUS_CHROMA)
  const near = (hue: number) => others.find((other) => hueGap(hue, other.hue) < STATUS_HUE_GAP)
  const from = near(color.h)?.name
  if (chroma === color.c && !from) return undefined
  for (let turn = 0; turn <= 180; turn += 1) {
    for (const hue of [color.h + turn, color.h - turn]) {
      const wrapped = ((hue % 360) + 360) % 360
      if (!near(wrapped)) return { color: { ...color, h: wrapped, c: chroma }, from }
    }
  }
  return { color: { ...color, c: chroma }, from }
}

function hueGap(one: number, other: number) {
  const gap = Math.abs(one - other) % 360
  return gap > 180 ? 360 - gap : gap
}

function seedsOf(theme: Theme, variant: ThemeVariant, contrast: number): Seeds {
  return {
    background: colorOf('seeds.background', variant.seeds.background),
    accent: colorOf('seeds.accent', variant.seeds.accent ?? theme.seeds.accent),
    contrast,
  }
}

function colorOf(key: string, text: string) {
  const color = parseColor(text)
  if (!color) {
    throw new Error(
      `The theme's color for ${key}, ${JSON.stringify(text)}, is not a color. Read a theme with readTheme before resolving it.`,
    )
  }
  return color
}

function surfaceOf(surfaces: Map<string, Picked>, name: string, caller: string): Picked {
  const surface = surfaces.get(name)
  if (!surface) {
    throw new Error(`The color role ${caller} is drawn on ${name}, which is not a surface role.`)
  }
  return surface
}

function surfacesOf(role: DrawnRole, surfaces: Map<string, Picked>) {
  return role.on.map((name) => surfaceOf(surfaces, name, role.name))
}

function shortestOn(
  role: DrawnRole,
  rgb: Rgb,
  alpha: number,
  on: readonly Picked[],
  target: number,
  glass: Map<string, number> | undefined,
) {
  let shortest: { name: string; ratio: number } | undefined
  for (const [index, surface] of on.entries()) {
    const name = role.on[index]
    if (name === undefined) continue
    const ratio = lowestOn(rgb, alpha, measuredOn({ ...role, on: [name] }, [surface], glass))
    if (ratio < target && (!shortest || ratio < shortest.ratio)) shortest = { name, ratio }
  }
  return shortest?.name as ColorRoleName | undefined
}

function lowestOn(rgb: Rgb, alpha: number, surfaces: Rgb[]) {
  let lowest = Infinity
  for (const surface of surfaces) {
    lowest = Math.min(lowest, wcagContrastRatio(drawnOn(rgb, alpha, surface), surface))
  }
  return lowest
}

export function windowColor(resolved: ResolvedTheme): string {
  // Electron: a window's backgroundColor is read as hex, rgb(), hsl() or a named color, never as oklch().
  return toHex(colorOf('sidebar', resolved.colors.sidebar))
}

const PALETTE_IDS = Object.keys(PALETTES) as PaletteId[]

export function cssVariables(resolved: ResolvedTheme): Record<string, string> {
  const cardSurface = cardSurfaceOf(resolved.colors.card)
  const vars: Record<string, string> = {}
  for (const [role, color] of Object.entries(resolved.colors)) vars[`--${role}`] = color
  for (const id of PALETTE_IDS) {
    const colors = paletteColorsForCard(id, cardSurface)
    for (const [index, color] of colors.entries()) vars[`--palette-${id}-${index + 1}`] = color
  }
  vars['--chart-extra-l'] = String(extraSeriesLightnessForCard(cardSurface))
  vars['--font-interface'] = resolved.fonts.interface.family
  vars['--font-code'] = resolved.fonts.code.family
  vars['--font-headings'] = resolved.fonts.heading.family
  vars['--radius'] = radiusCss(resolved.radius)
  return vars
}
