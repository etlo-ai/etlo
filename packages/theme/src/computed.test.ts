import { describe, expect, test } from 'bun:test'
import { drawnIn } from './index'

describe('whether a computed color is drawn in a role’s color', () => {
  test('the same color written the same way is drawn in it, fully', () => {
    expect(drawnIn('oklch(0.205 0 0)', 'oklch(0.205 0 0)')).toBe(1)
    expect(drawnIn('rgb(26, 43, 60)', 'rgb(26, 43, 60)')).toBe(1)
  })

  test('a browser’s other spellings of the same color are drawn in it', () => {
    expect(drawnIn('oklab(0.627955 0.224863 0.125846)', 'rgb(255, 0, 0)')).toBeCloseTo(1, 3)
    expect(drawnIn('color(srgb 1 0 0)', 'rgb(255, 0, 0)')).toBeCloseTo(1, 3)
    expect(drawnIn('oklch(0.627955 0.257683 29.2339)', 'rgb(255, 0, 0)')).toBeCloseTo(1, 3)
    expect(drawnIn('rgb(255 0 0)', '#ff0000')).toBe(1)
  })

  test('a color drawn at part of its opacity says how much', () => {
    // Tailwind: bg-muted/60 is a color-mix() in oklab with transparent.
    expect(drawnIn('oklab(0.965 0 0 / 0.6)', 'oklch(0.965 0 0)')).toBeCloseTo(0.6, 3)
    expect(drawnIn('oklch(0.646 0.222 41.116 / 0.18)', 'oklch(0.646 0.222 41.116)')).toBeCloseTo(0.18, 3)
    expect(drawnIn('rgba(26, 43, 60, 0.5)', 'rgb(26, 43, 60)')).toBeCloseTo(0.5, 3)
    expect(drawnIn('oklch(1 0 0 / 5%)', 'oklch(1 0 0 / 10%)')).toBeCloseTo(0.5, 3)
  })

  test('another color, or a more opaque one than the role’s, is not drawn in it', () => {
    expect(drawnIn('oklch(0.97 0 0)', 'oklch(0.965 0 0)')).toBeUndefined()
    expect(drawnIn('oklch(0.6 0.1 20)', 'oklch(0.6 0.1 200)')).toBeUndefined()
    expect(drawnIn('oklch(1 0 0 / 0.2)', 'oklch(1 0 0 / 0.1)')).toBeUndefined()
  })

  test('nothing drawn, or text no browser writes for a color, is drawn in no color', () => {
    expect(drawnIn('rgba(0, 0, 0, 0)', 'rgb(0, 0, 0)')).toBeUndefined()
    expect(drawnIn('transparent', 'rgb(0, 0, 0)')).toBeUndefined()
    expect(drawnIn('url(#gradient)', 'rgb(0, 0, 0)')).toBeUndefined()
    expect(drawnIn('rgb(0, 0, 0)', 'var(--card)')).toBeUndefined()
  })

  test('a gray reads the same whatever hue a browser writes for it', () => {
    expect(drawnIn('oklch(0.5 0 none)', 'oklch(0.5 0 120)')).toBe(1)
  })
})
