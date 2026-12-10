import {
  contrastBetweenLuminances,
  hueAxes,
  labDifference,
  luminance,
  oklabOfRgb,
  parseColor,
  rgbPairWithAxes,
  rgbToHex,
  toRgb,
  toRgbWithAxes,
  type Color,
  type HueAxes,
  type Oklab,
  type Rgb,
} from './color'
import { CONTRAST, TOLD_APART } from './role'
import { isLightRgb } from './seeded'
import { solve } from './solver'

export interface Palette {
  name: string
  tonal: boolean
  light: readonly string[]
  dark: readonly string[]
}

export const PALETTES = {
  ocean: {
    name: 'Ocean',
    tonal: true,
    light: ['#045c72', '#02768b', '#0590a2', '#39aab6', '#62c1c6'],
    dark: ['#72dee4', '#3fbfcc', '#059eb1', '#097f95', '#03657d'],
  },
  sunset: {
    name: 'Sunset',
    tonal: false,
    light: ['#eb5117', '#ad248c', '#cc8603', '#6e3ead', '#c20048'],
    dark: ['#f06026', '#d54baa', '#c38608', '#955fd8', '#cd144a'],
  },
  forest: {
    name: 'Forest',
    tonal: true,
    light: ['#04623f', '#027e47', '#38964d', '#5fae52', '#87c45c'],
    dark: ['#a1e077', '#75c568', '#44aa5a', '#1f8d54', '#027048'],
  },
  mono: {
    name: 'Mono',
    tonal: true,
    light: ['#2e2e2e', '#4d4d4d', '#6f6f6f', '#8f8f8f', '#b1b1b1'],
    dark: ['#e8e8e8', '#c1c1c1', '#9b9b9b', '#777777', '#585858'],
  },
  neon: {
    name: 'Neon',
    tonal: false,
    light: ['#cd1bc6', '#56a700', '#079db6', '#eb7007', '#783ff5'],
    dark: ['#e04ad8', '#59ac01', '#08a6ba', '#df7407', '#a083ff'],
  },
} as const satisfies Record<string, Palette>

export type PaletteId = keyof typeof PALETTES

interface ParsedSwatch {
  text: string
  color: Color
  axes: HueAxes
  rgb: Rgb
}

interface ParsedPalette {
  tonal: boolean
  light: readonly ParsedSwatch[]
  dark: readonly ParsedSwatch[]
}

const parseRamp = (ramp: readonly string[]): ParsedSwatch[] =>
  ramp.map((text) => {
    const color = parseColor(text)
    if (!color) throw new Error(`Built-in palette color ${JSON.stringify(text)} is invalid`)
    const axes = hueAxes(color.h)
    return { text, color, axes, rgb: toRgbWithAxes(color.l, color.c, axes) }
  })

const parsePalette = (palette: Palette): ParsedPalette => ({
  tonal: palette.tonal,
  light: parseRamp(palette.light),
  dark: parseRamp(palette.dark),
})

const PARSED_PALETTES: Record<PaletteId, ParsedPalette> = {
  ocean: parsePalette(PALETTES.ocean),
  sunset: parsePalette(PALETTES.sunset),
  forest: parsePalette(PALETTES.forest),
  neon: parsePalette(PALETTES.neon),
  mono: parsePalette(PALETTES.mono),
}

export interface CardSurface {
  rgb: Rgb
  lum: number
  onLight: boolean
}

export function cardSurfaceOf(card: string): CardSurface {
  const color = parseColor(card)
  if (!color) {
    throw new Error(
      `The card color ${JSON.stringify(card)} is not a color. Pass the card of a theme resolved with resolveTheme.`,
    )
  }
  const rgb = toRgb(color)
  return { rgb, lum: luminance(rgb), onLight: isLightRgb(rgb) }
}

const TONAL_STEP_CONTRAST = 2

function neighboursOf(
  drawn: readonly { text: string; rgb: Rgb; lab: Oklab }[],
  index: number,
  total: number,
) {
  const previous = drawn[index - 1]
  if (!previous) return []
  const first = drawn[0]
  return index === total - 1 && first ? [previous, first] : [previous]
}

export function paletteColorsForCard(palette: PaletteId, card: CardSurface): string[] {
  const { light, dark, tonal } = PARSED_PALETTES[palette]
  const swatches = card.onLight ? light : dark
  if (tonal) return shiftedRamp(swatches, card.lum, card.onLight)
  const toward = card.onLight ? -1 : 1
  const drawn: { text: string; rgb: Rgb; lab: Oklab }[] = []
  for (const [index, swatch] of swatches.entries()) {
    const { text, color, axes, rgb: baseRgb } = swatch
    const rgbAt = (distance: number) =>
      distance === 0
        ? baseRgb
        : toRgbWithAxes(Math.min(1, Math.max(0, color.l + toward * distance)), color.c, axes)
    const reaches = (distance: number) =>
      contrastBetweenLuminances(luminance(rgbAt(distance)), card.lum) >= CONTRAST.mark
    let readableText = text
    let readableRgb = baseRgb
    if (!reaches(0)) {
      const move = leastMove(reaches)
      readableRgb = rgbAt(move)
      readableText = rgbToHex(readableRgb, color.alpha)
    }
    const beside = neighboursOf(drawn, index, swatches.length)
    drawn.push(toldApart(color, readableText, readableRgb, beside, card.rgb))
  }
  return drawn.map((entry) => entry.text)
}

function toldApart(
  color: Color,
  readableText: string,
  readableRgb: Rgb,
  beside: readonly { rgb: Rgb; lab: Oklab }[],
  surface: Rgb,
): { text: string; rgb: Rgb; lab: Oklab } {
  const readableLab = oklabOfRgb(readableRgb)
  const isApart = (lab: Oklab) => beside.every((neighbour) => labDifference(lab, neighbour.lab) >= TOLD_APART)
  if (isApart(readableLab)) return { text: readableText, rgb: readableRgb, lab: readableLab }
  const hold = {
    surfaces: [surface],
    target: CONTRAST.mark,
    neighbours: beside.map((neighbour) => neighbour.rgb),
    apart: TOLD_APART,
  }
  const solved = solve(color, hold)
  if (solved && solved.reached >= CONTRAST.mark) {
    const solvedLab = oklabOfRgb(solved.rgb)
    if (isApart(solvedLab)) return { text: solved.drawn, rgb: solved.rgb, lab: solvedLab }
  }
  return { text: readableText, rgb: readableRgb, lab: readableLab }
}

function movedLightness(first: number, last: number, strongestEnd: number, toward: number, distance: number) {
  let toFirst = first + toward * distance
  const toLast = last + toward * distance
  if (toward * (toFirst - strongestEnd) > 0) toFirst = strongestEnd
  const span = last - first
  const toSpan = toLast - toFirst
  return (l: number) => Math.min(1, Math.max(0, toFirst + (span === 0 ? 0 : ((l - first) / span) * toSpan)))
}

function shiftedRamp(swatches: readonly ParsedSwatch[], surfaceLum: number, light: boolean): string[] {
  const firstSwatch = swatches[0]
  const lastSwatch = swatches.at(-1)
  if (!firstSwatch || !lastSwatch) return []
  const first = firstSwatch.color.l
  const last = lastSwatch.color.l
  const strongestEnd = light ? 0 : 1
  const toward = light ? -1 : 1
  const reachesAt = (distance: number) => {
    const mapL = distance === 0 ? null : movedLightness(first, last, strongestEnd, toward, distance)
    for (const [index, swatch] of swatches.entries()) {
      const rgb =
        mapL === null ? swatch.rgb : toRgbWithAxes(mapL(swatch.color.l), swatch.color.c, swatch.axes)
      const target = index === 0 ? CONTRAST.mark : TONAL_STEP_CONTRAST
      if (contrastBetweenLuminances(luminance(rgb), surfaceLum) < target) return false
    }
    return true
  }
  if (reachesAt(0)) return swatches.map((swatch) => swatch.text)
  const mapL = movedLightness(first, last, strongestEnd, toward, leastMove(reachesAt))
  return swatches.map((swatch) =>
    rgbToHex(toRgbWithAxes(mapL(swatch.color.l), swatch.color.c, swatch.axes), swatch.color.alpha),
  )
}

const HALVINGS = 12

function leastMove(reaches: (distance: number) => boolean) {
  if (!reaches(1)) return 1
  let short = 0
  let enough = 1
  for (let halving = 0; halving < HALVINGS; halving++) {
    const middle = (short + enough) / 2
    if (reaches(middle)) enough = middle
    else short = middle
  }
  return enough
}

export const EXTRA_SERIES_CHROMA = 0.16

const GOLDEN_ANGLE_DEGREES = 137.5

export const extraSeriesHue = (seriesIndex: number) => (seriesIndex * GOLDEN_ANGLE_DEGREES) % 360

export const EXTRA_SERIES_HUES = Array.from({ length: 40 }, (_, at) => extraSeriesHue(at + 5))

const EXTRA_SERIES_AXES = EXTRA_SERIES_HUES.map(hueAxes)

const STOCK_EXTRA_LIGHTNESS = { light: 0.6, dark: 0.68 }

export function extraSeriesLightnessForCard(card: CardSurface): number {
  const start = card.onLight ? STOCK_EXTRA_LIGHTNESS.light : STOCK_EXTRA_LIGHTNESS.dark
  const reachesAt = (l: number) => {
    for (const axes of EXTRA_SERIES_AXES) {
      const { clipped, mapped } = rgbPairWithAxes(l, EXTRA_SERIES_CHROMA, axes)
      if (contrastBetweenLuminances(luminance(clipped), card.lum) < CONTRAST.mark) return false
      if (mapped !== clipped && contrastBetweenLuminances(luminance(mapped), card.lum) < CONTRAST.mark) {
        return false
      }
    }
    return true
  }
  if (reachesAt(start)) return start
  const toward = card.onLight ? -1 : 1
  const at = (distance: number) => Math.min(1, Math.max(0, start + toward * distance))
  const distance = roundedUpToStylesheetThousandths(leastMove((tried) => reachesAt(at(tried))))
  return Math.round(at(distance) * 1000) / 1000
}

function roundedUpToStylesheetThousandths(distance: number) {
  return Math.ceil(distance * 1000) / 1000
}
