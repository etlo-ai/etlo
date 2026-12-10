export type Rgb = readonly [number, number, number]

type LinearRgb = readonly [number, number, number]

interface Oklab {
  l: number
  a: number
  b: number
}

export function hexChannels(hex: string): Rgb {
  const at = (index: number) => Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16)
  return [at(0), at(1), at(2)]
}

function srgbChannelToLinear(channel: number) {
  const value = channel / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

export function linearToSrgbChannel(linear: number) {
  const encoded = linear <= 0.0031308 ? linear * 12.92 : 1.055 * linear ** (1 / 2.4) - 0.055
  return Math.round(encoded * 255)
}

export function linearSrgb(rgb: Rgb): LinearRgb {
  return [srgbChannelToLinear(rgb[0]), srgbChannelToLinear(rgb[1]), srgbChannelToLinear(rgb[2])]
}

function wcagRelativeLuminance(rgb: Rgb) {
  const [r, g, b] = linearSrgb(rgb)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

export function wcagContrastRatio(one: Rgb, other: Rgb) {
  const [darker, lighter] = [wcagRelativeLuminance(one), wcagRelativeLuminance(other)].sort(
    (a, b) => a - b,
  ) as [number, number]
  return (lighter + 0.05) / (darker + 0.05)
}

export function oklabFromLinearSrgb([r, g, b]: LinearRgb): Oklab {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  }
}

export function oklabOf(rgb: Rgb): Oklab {
  return oklabFromLinearSrgb(linearSrgb(rgb))
}

export function linearSrgbFromOklch(l: number, c: number, hueDegrees: number): LinearRgb {
  const a = c * Math.cos((hueDegrees * Math.PI) / 180)
  const b = c * Math.sin((hueDegrees * Math.PI) / 180)
  const long = (l + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const medium = (l - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const short = (l - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [
    4.0767416621 * long - 3.3077115913 * medium + 0.2309699292 * short,
    -1.2684380046 * long + 2.6097574011 * medium - 0.3413193965 * short,
    -0.0041960863 * long - 0.7034186147 * medium + 1.707614701 * short,
  ]
}

export function oklabDistance(one: Oklab, other: Oklab) {
  return Math.hypot(one.l - other.l, one.a - other.a, one.b - other.b)
}

export function oklchHueDegrees({ a, b }: Oklab) {
  return ((Math.atan2(b, a) * 180) / Math.PI + 360) % 360
}

export function oklchChroma({ a, b }: Oklab) {
  return Math.hypot(a, b)
}

export function clippedRgb({ l, c, h }: { l: number; c: number; h: number }): Rgb {
  const [r, g, b] = linearSrgbFromOklch(l, c, h)
  return [
    linearToSrgbChannel(Math.min(1, Math.max(0, r))),
    linearToSrgbChannel(Math.min(1, Math.max(0, g))),
    linearToSrgbChannel(Math.min(1, Math.max(0, b))),
  ]
}
