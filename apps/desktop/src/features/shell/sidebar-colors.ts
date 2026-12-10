import type { CSSProperties } from 'react'
import type { SwatchOption } from '~/components/ui/swatch'

export const FOLDER_COLORS: readonly SwatchOption<string>[] = [
  { name: 'Teal', value: '#46b29d', color: '#46b29d' },
  { name: 'Green', value: '#5ea86b', color: '#5ea86b' },
  { name: 'Blue', value: '#5c8dd6', color: '#5c8dd6' },
  { name: 'Indigo', value: '#7776cc', color: '#7776cc' },
  { name: 'Violet', value: '#9b79cf', color: '#9b79cf' },
  { name: 'Pink', value: '#cd70a1', color: '#cd70a1' },
  { name: 'Coral', value: '#d68265', color: '#d68265' },
  { name: 'Amber', value: '#c79a42', color: '#c79a42' },
  { name: 'Slate', value: '#8a92a6', color: '#8a92a6' },
]

const HEX = /^#[0-9a-f]{6}$/i
const PRESETS = new Set(FOLDER_COLORS.map((option) => option.value))

const NEUTRAL_CHROMA = 0.015
const MAX_CHROMA = 0.135
const INK_MAX_CHROMA = 0.13
const TINT_L_MIN = 0.56
const TINT_L_MAX = 0.72
const INK_DARK_L = 0.78
const INK_LIGHT_L = 0.45

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)

function hexToOklch(hex: string): [number, number, number] {
  const r = parseInt(hex.slice(1, 3), 16) / 255
  const g = parseInt(hex.slice(3, 5), 16) / 255
  const b = parseInt(hex.slice(5, 7), 16) / 255
  const lr = toLinear(r)
  const lg = toLinear(g)
  const lb = toLinear(b)
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb)
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb)
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb)
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  const C = Math.hypot(A, B)
  const H = C < 1e-6 ? 0 : (Math.atan2(B, A) * 180) / Math.PI
  return [L, C, H < 0 ? H + 360 : H]
}

function oklchToLinearRgb(L: number, C: number, H: number): [number, number, number] {
  const rad = (H * Math.PI) / 180
  const A = C * Math.cos(rad)
  const B = C * Math.sin(rad)
  const l_ = L + 0.3963377774 * A + 0.2158037573 * B
  const m_ = L - 0.1055613458 * A - 0.0638541728 * B
  const s_ = L - 0.0894841775 * A - 1.291485548 * B
  const l = l_ * l_ * l_
  const m = m_ * m_ * m_
  const s = s_ * s_ * s_
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ]
}

const inGamut = ([r, g, b]: [number, number, number]): boolean =>
  r >= -1e-4 && r <= 1.0001 && g >= -1e-4 && g <= 1.0001 && b >= -1e-4 && b <= 1.0001

function oklchToHex(L: number, C: number, H: number): string {
  let rgb = oklchToLinearRgb(L, C, H)
  if (!inGamut(rgb)) {
    let lo = 0
    let hi = C
    for (let i = 0; i < 16; i += 1) {
      const mid = (lo + hi) / 2
      if (inGamut(oklchToLinearRgb(L, mid, H))) lo = mid
      else hi = mid
    }
    rgb = oklchToLinearRgb(L, lo, H)
  }
  const byte = (v: number) =>
    Math.round(Math.min(1, Math.max(0, toSrgb(Math.min(1, Math.max(0, v))))) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(rgb[0])}${byte(rgb[1])}${byte(rgb[2])}`
}

export function clampSectionColor(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !HEX.test(raw)) return undefined
  const lower = raw.toLowerCase()
  if (PRESETS.has(lower)) return lower
  const [L, C, H] = hexToOklch(lower)
  const safeC = C < NEUTRAL_CHROMA ? 0 : Math.min(C, MAX_CHROMA)
  const safeL = Math.min(TINT_L_MAX, Math.max(TINT_L_MIN, L))
  return oklchToHex(safeL, safeC, H)
}

function sectionTintColors(raw: unknown): { tint: string; inkDark: string; inkLight: string } | undefined {
  const tint = clampSectionColor(raw)
  if (!tint) return undefined
  const [, C, H] = hexToOklch(tint)
  const inkC = C < NEUTRAL_CHROMA ? 0 : Math.min(C, INK_MAX_CHROMA)
  return {
    tint,
    inkDark: oklchToHex(INK_DARK_L, inkC, H),
    inkLight: oklchToHex(INK_LIGHT_L, inkC, H),
  }
}

export function sectionTintStyle(raw: unknown): CSSProperties | undefined {
  const resolved = sectionTintColors(raw)
  if (!resolved) return undefined
  return {
    '--section-tint': resolved.tint,
    '--section-ink-dark': resolved.inkDark,
    '--section-ink-light': resolved.inkLight,
  } as CSSProperties
}
