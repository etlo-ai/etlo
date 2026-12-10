import {
  contrastBetweenLuminances,
  drawnOn,
  fromRgb,
  luminance,
  toRgb,
  wcagContrastRatio,
  type Color,
  type Rgb,
} from './color'
import { CONTRAST, DEFAULT_CONTRAST, contrastTarget, type FromSeeds } from './role'

export interface Amounts {
  onLight: number
  onDark: number
}

const BLACK: Rgb = [0, 0, 0]
const WHITE: Rgb = [255, 255, 255]

export function isLightRgb(drawn: Rgb) {
  const lum = luminance(drawn)
  return contrastBetweenLuminances(0, lum) >= contrastBetweenLuminances(1, lum)
}

export function isLight(surface: Color) {
  return isLightRgb(toRgb(surface))
}

function atLightness(color: Color, lightness: number): Color {
  return { ...color, l: Math.min(1, Math.max(0, lightness)) }
}

export const page: FromSeeds = ({ seeds }) => seeds.background

export const accent: FromSeeds = ({ seeds }) => seeds.accent

export const stock: FromSeeds = ({ stock }) => stock

export function surface(step: Amounts): FromSeeds {
  return ({ seeds }) => {
    const light = isLight(seeds.background)
    const amount = light ? step.onLight : step.onDark
    const textReaches = (color: Color) => wcagContrastRatio(light ? BLACK : WHITE, toRgb(color))
    const wanted = atLightness(seeds.background, seeds.background.l + amount)
    if (
      Math.abs(wanted.l - seeds.background.l) > 0.005 &&
      textReaches(wanted) >= contrastTarget(CONTRAST.text, seeds.contrast)
    ) {
      return wanted
    }
    const other = atLightness(seeds.background, seeds.background.l - amount)
    return textReaches(other) >= contrastTarget(CONTRAST.text, seeds.contrast) ||
      textReaches(other) > textReaches(wanted)
      ? other
      : wanted
  }
}

const TEXT_CHROMA = 0.03

const SOFTEST = 0.85
const STRONGEST = 1.25

function textAt(distance: Amounts, softens: boolean): FromSeeds {
  return ({ seeds, on }) => {
    const under = on[0] ?? seeds.background
    const light = isLight(under)
    const usual = light ? distance.onLight : distance.onDark
    const away = (seeds.contrast - DEFAULT_CONTRAST) / DEFAULT_CONTRAST
    const scale = away >= 0 ? 1 + away * (STRONGEST - 1) : softens ? 1 + away * (1 - SOFTEST) : 1
    const lightness = under.l + (light ? -1 : 1) * usual * scale
    return { ...atLightness(under, lightness), c: Math.min(under.c, TEXT_CHROMA), alpha: 1 }
  }
}

function text(distance: Amounts): FromSeeds {
  return textAt(distance, true)
}

export const strongText = text({ onLight: 0.83, onDark: 0.84 })

export function dimText(distance: Amounts): FromSeeds {
  return textAt(distance, false)
}

export function line(opacity: Amounts): FromSeeds {
  return ({ seeds, on }) => {
    const light = isLight(on[0] ?? seeds.background)
    const usual = light ? opacity.onLight : opacity.onDark
    const alpha = Math.min(1, usual * 2 ** (seeds.contrast / DEFAULT_CONTRAST - 1))
    return { l: light ? 0 : 1, c: 0, h: 0, alpha }
  }
}

export function inColorOf(mark: string): FromSeeds {
  return ({ earlier }) => ({ ...earlier(mark), alpha: 1 })
}

export function opaqueLine(opacity: Amounts): FromSeeds {
  const translucent = line(opacity)
  return (given) => {
    const under = toRgb(given.on[0] ?? given.seeds.background)
    const over = translucent(given)
    return fromRgb(drawnOn(toRgb(over), over.alpha, under))
  }
}
