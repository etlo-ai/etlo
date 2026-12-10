export interface Color {
  l: number
  c: number
  h: number
  alpha: number
}

export type Rgb = readonly [number, number, number]

const HEX = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i
const NUMBER = String.raw`(\d+(?:\.\d+)?|\.\d+)`
const OKLCH = new RegExp(
  String.raw`^oklch\(\s*${NUMBER}(%?)\s+${NUMBER}\s+(?:${NUMBER}|none)(?:\s*/\s*${NUMBER}(%?))?\s*\)$`,
)

const MAX_CHROMA = 1

export const COLOR_FORMS = 'a hex color such as #1a2b3c, or oklch(L C H) such as oklch(0.62 0.19 250)'

export function parseColor(text: string): Color | undefined {
  const hex = HEX.exec(text)?.[1]
  if (hex) return fromHex(hex)
  const oklch = OKLCH.exec(text)
  if (!oklch) return undefined
  const [, l = '', lPercent, c = '', h, alpha, alphaPercent] = oklch
  const color = {
    l: Number(l) / (lPercent ? 100 : 1),
    c: Number(c),
    h: h === undefined ? 0 : Number(h) % 360,
    alpha: alpha === undefined ? 1 : Number(alpha) / (alphaPercent ? 100 : 1),
  }
  const inRange = Number.isFinite(color.h) && color.c <= MAX_CHROMA && color.l <= 1 && color.alpha <= 1
  return inRange ? color : undefined
}

function fromHex(digits: string): Color {
  const long = digits.length <= 4 ? digits.replace(/./g, '$&$&') : digits
  const channel = (index: number) => Number.parseInt(long.slice(index * 2, index * 2 + 2), 16)
  const alpha = long.length === 8 ? channel(3) / 255 : 1
  return { ...fromRgb([channel(0), channel(1), channel(2)]), alpha }
}

function linearChannel(channel: number) {
  const value = channel / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

const LINEAR_CHANNEL_BY_BYTE = Array.from({ length: 256 }, (_, byte) => linearChannel(byte))

function linearOf(channel: number) {
  return LINEAR_CHANNEL_BY_BYTE[channel] ?? linearChannel(channel)
}

function linearLight(rgb: Rgb): [number, number, number] {
  return [linearOf(rgb[0]), linearOf(rgb[1]), linearOf(rgb[2])]
}

export type Oklab = readonly [number, number, number]

export function oklabOfRgb(rgb: Rgb): Oklab {
  const [r, g, b] = linearLight(rgb)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ]
}

export function fromRgb(rgb: Rgb): Color {
  const [l, a, bAxis] = oklabOfRgb(rgb)
  const hue = (Math.atan2(bAxis, a) * 180) / Math.PI
  return {
    l,
    c: Math.hypot(a, bAxis),
    h: hue < 0 ? hue + 360 : hue,
    alpha: 1,
  }
}

export interface HueAxes {
  cos: number
  sin: number
}

export function hueAxes(hueDegrees: number): HueAxes {
  return { cos: Math.cos((hueDegrees * Math.PI) / 180), sin: Math.sin((hueDegrees * Math.PI) / 180) }
}

function linearRgbAt(l: number, c: number, axes: HueAxes): [number, number, number] {
  const a = c * axes.cos
  const b = c * axes.sin
  const long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ]
}

const EIGHT_BIT_ROUNDING_SLACK = 0.5 / 255 / 12.92

function channelInRange(channel: number) {
  return channel >= -EIGHT_BIT_ROUNDING_SLACK && channel <= 1 + EIGHT_BIT_ROUNDING_SLACK
}

function inRangeAt(l: number, c: number, axes: HueAxes) {
  const [r, g, b] = linearRgbAt(l, c, axes)
  return channelInRange(r) && channelInRange(g) && channelInRange(b)
}

function mappedChroma(l: number, c: number, axes: HueAxes): number {
  let low = 0
  let high = c
  for (let step = 0; step < 24; step++) {
    const middle = (low + high) / 2
    if (inRangeAt(l, middle, axes)) low = middle
    else high = middle
  }
  return low
}

export function toRgbWithAxes(l: number, c: number, axes: HueAxes): Rgb {
  if (c === 0) {
    const byte = encodedByte(l * l * l)
    return [byte, byte, byte]
  }
  const initial = linearRgbAt(l, c, axes)
  if (channelInRange(initial[0]) && channelInRange(initial[1]) && channelInRange(initial[2])) {
    return [encodedByte(initial[0]), encodedByte(initial[1]), encodedByte(initial[2])]
  }
  const [r, g, b] = linearRgbAt(l, mappedChroma(l, c, axes), axes)
  return [encodedByte(r), encodedByte(g), encodedByte(b)]
}

export function rgbPairWithAxes(l: number, c: number, axes: HueAxes): { clipped: Rgb; mapped: Rgb } {
  if (c === 0) {
    const byte = encodedByte(l * l * l)
    const rgb: Rgb = [byte, byte, byte]
    return { clipped: rgb, mapped: rgb }
  }
  const initial = linearRgbAt(l, c, axes)
  const clipped: Rgb = [encodedByte(initial[0]), encodedByte(initial[1]), encodedByte(initial[2])]
  if (channelInRange(initial[0]) && channelInRange(initial[1]) && channelInRange(initial[2])) {
    return { clipped, mapped: clipped }
  }
  const [r, g, b] = linearRgbAt(l, mappedChroma(l, c, axes), axes)
  return { clipped, mapped: [encodedByte(r), encodedByte(g), encodedByte(b)] }
}

export function inScreenRange(color: Color): Color {
  const axes = hueAxes(color.h)
  if (inRangeAt(color.l, color.c, axes)) return color
  return { ...color, c: mappedChroma(color.l, color.c, axes) }
}

export function toRgb(color: Color): Rgb {
  if (color.c === 0) {
    const byte = encodedByte(color.l * color.l * color.l)
    return [byte, byte, byte]
  }
  return toRgbWithAxes(color.l, color.c, hueAxes(color.h))
}

function encodedByte(linear: number) {
  const value = Math.min(1, Math.max(0, linear))
  const encoded = value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255)
}

export function drawnOn(rgb: Rgb, alpha: number, surface: Rgb): Rgb {
  if (alpha === 1) return rgb
  const mix = (index: 0 | 1 | 2) => Math.round(rgb[index] * alpha + surface[index] * (1 - alpha))
  return [mix(0), mix(1), mix(2)]
}

export function luminance(rgb: Rgb) {
  const [r, g, b] = linearLight(rgb)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function contrastBetweenLuminances(one: number, other: number) {
  return one >= other ? (one + 0.05) / (other + 0.05) : (other + 0.05) / (one + 0.05)
}

export function wcagContrastRatio(one: Rgb, other: Rgb) {
  return contrastBetweenLuminances(luminance(one), luminance(other))
}

export function labDifference(one: Oklab, other: Oklab) {
  return Math.hypot(one[0] - other[0], one[1] - other[1], one[2] - other[2])
}

export function difference(one: Rgb, other: Rgb) {
  return labDifference(oklabOfRgb(one), oklabOfRgb(other))
}

const HEX_BYTE = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, '0'))

export function rgbToHex(rgb: Rgb, alpha = 1) {
  const base = `#${HEX_BYTE[rgb[0]]}${HEX_BYTE[rgb[1]]}${HEX_BYTE[rgb[2]]}`
  return alpha === 1 ? base : `${base}${HEX_BYTE[Math.round(alpha * 255)]}`
}

export function toHex(color: Color) {
  return rgbToHex(toRgb(color), color.alpha)
}
