import {
  contrastBetweenLuminances,
  drawnOn,
  hueAxes,
  labDifference,
  luminance,
  oklabOfRgb,
  rgbToHex,
  toRgbWithAxes,
  type Color,
  type Rgb,
} from './color'

const LIGHTNESS_STEP = 0.002

export interface Solved {
  drawn: string
  color: Color
  rgb: Rgb
  reached: number
}

export interface Hold {
  surfaces: readonly Rgb[]
  target: number
  neighbours: readonly Rgb[]
  apart: number
}

export function solve(color: Color, hold: Hold): Solved | undefined {
  const axes = hueAxes(color.h)
  const surfaces = hold.surfaces.map((surface) => ({ surface, lum: luminance(surface) }))
  const neighbourLabs = hold.neighbours.map(oklabOfRgb)
  const firstSurface = hold.surfaces[0]

  const measure = (l: number, alpha: number) => {
    const rgb = toRgbWithAxes(l, color.c, axes)
    let reached = Infinity
    for (const { surface, lum } of surfaces) {
      const onSurface = drawnOn(rgb, alpha, surface)
      reached = Math.min(reached, contrastBetweenLuminances(luminance(onSurface), lum))
    }
    let apart = Infinity
    if (neighbourLabs.length > 0) {
      const onFirst = firstSurface ? drawnOn(rgb, alpha, firstSurface) : rgb
      const lab = oklabOfRgb(onFirst)
      for (const neighbour of neighbourLabs) apart = Math.min(apart, labDifference(lab, neighbour))
    }
    return { rgb, reached, holds: Math.min(reached / hold.target, apart / hold.apart) }
  }
  const initial = measure(color.l, color.alpha)
  if (initial.holds >= 1) return undefined

  const alpha = Math.round(color.alpha * 255) / 255
  let best = { l: color.l, ...(alpha === color.alpha ? initial : measure(color.l, alpha)) }
  const tryLightness = (l: number) => {
    const measured = measure(l, alpha)
    if (measured.holds > best.holds) best = { l, ...measured }
  }
  let hitLow = false
  let hitHigh = false
  for (let distance = LIGHTNESS_STEP; distance <= 1; distance += LIGHTNESS_STEP) {
    if (!hitLow) {
      const low = Math.max(0, color.l - distance)
      hitLow = low === 0
      tryLightness(low)
    }
    if (!hitHigh) {
      const high = Math.min(1, color.l + distance)
      hitHigh = high === 1
      tryLightness(high)
    }
    if (best.holds >= 1 || (hitLow && hitHigh)) break
  }
  return {
    drawn: rgbToHex(best.rgb, alpha),
    color: { ...color, l: best.l, alpha },
    rgb: best.rgb,
    reached: best.reached,
  }
}
