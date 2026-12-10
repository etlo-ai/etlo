import { describe, expect, test } from 'bun:test'
import { STOCK_THEME, resolveTheme, type ColorRoleName, type Theme } from './index'
import {
  hexChannels,
  oklabOf,
  oklchChroma,
  oklchHueDegrees,
  wcagContrastRatio,
  type Rgb,
} from './testing/published-formulas'

describe('the stock look’s status colors', () => {
  test('draw their words in their mark’s color, moved in lightness only where it would not read', () => {
    const light = resolveTheme(STOCK_THEME, 'light').colors
    const dark = resolveTheme(STOCK_THEME, 'dark').colors

    expect(light['destructive-foreground']).toBe('#cf222e')
    expect(dark['destructive-foreground']).toBe('oklch(0.704 0.191 22.216)')
    expect(light['success-foreground']).toBe('#1a7f37')
    expect(dark['success-foreground']).toBe('oklch(0.696 0.17 162.48)')
    expect(light['info-foreground']).toBe('#8a4fff')
    expect(dark['info-foreground']).toBe('#a07dff')
    expect(light['warning-foreground']).toBe('#9a6700')
    expect(dark['warning-foreground']).toBe('oklch(0.815 0.165 84)')
  })
})

function themeWith(colors: Partial<Record<ColorRoleName, string>>, background = '#ffffff'): Theme {
  return {
    version: 1,
    workingOut: 1,
    id: 'status',
    name: 'Status',
    seeds: { accent: '#3355cc', contrast: 50 },
    light: { seeds: { background }, colors },
  }
}

function channels(hex: string): { rgb: Rgb; alpha: number } {
  return { rgb: hexChannels(hex), alpha: hex.length === 9 ? Number.parseInt(hex.slice(7, 9), 16) / 255 : 1 }
}

function contrast(one: string, other: string) {
  return wcagContrastRatio(hexChannels(one), hexChannels(other))
}

function hueOf(hex: string) {
  const lab = oklabOf(hexChannels(hex))
  return { hue: oklchHueDegrees(lab), chroma: oklchChroma(lab) }
}

function gap(one: number, other: number) {
  const apart = Math.abs(one - other) % 360
  return apart > 180 ? 360 - apart : apart
}

describe('a theme moving the status colors', () => {
  test('a good set to blue is drawn blue, and its words follow in a blue that reads', () => {
    const { colors } = resolveTheme(themeWith({ success: '#2f6fdb' }), 'light')

    expect(colors.success).toBe('#2f6fdb')
    expect(Math.abs(hueOf(colors['success-foreground']).hue - hueOf('#2f6fdb').hue)).toBeLessThan(3)
    expect(contrast(colors['success-foreground'], '#ffffff')).toBeGreaterThanOrEqual(4.5)
  })

  test('a good set to bad’s own red is turned away from it, and the turn is listed', () => {
    const resolved = resolveTheme(themeWith({ destructive: '#d42020', success: '#d42020' }), 'light')

    expect(resolved.colors.destructive).toBe('#d42020')
    expect(gap(hueOf(resolved.colors.success).hue, hueOf('#d42020').hue)).toBeGreaterThanOrEqual(44.5)
    expect(resolved.adjusted.map((adjustment) => adjustment.role)).toContain('success')
  })

  test('a warning in gray is given a hue of its own, away from good and bad', () => {
    const { colors } = resolveTheme(themeWith({ warning: '#777777' }), 'light')

    const warning = hueOf(colors.warning)
    expect(warning.chroma).toBeGreaterThan(0.07)
    expect(gap(warning.hue, hueOf(colors.destructive).hue)).toBeGreaterThanOrEqual(44.5)
    expect(gap(warning.hue, hueOf(colors.success).hue)).toBeGreaterThanOrEqual(44.5)
  })
})

function over(hex: string, surface: string) {
  const { rgb, alpha } = channels(hex)
  const under = channels(surface).rgb
  const mixed = rgb.map((channel, index) => Math.round(channel * alpha + under[index]! * (1 - alpha)))
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

describe('good, warning and bad across a spread of seeds and of hues set by hand', () => {
  const backgrounds = {
    light: ['#ffffff', '#fbf7f1', 'oklch(0.96 0.03 250)', 'oklch(0.9 0.05 140)', 'oklch(0.94 0.04 20)'],
    dark: ['#000000', '#1d1a17', 'oklch(0.2 0.04 260)', 'oklch(0.16 0.03 150)', 'oklch(0.25 0.05 330)'],
  } as const
  const statusSets: Record<string, Partial<Record<ColorRoleName, string>>> = {
    'nothing set': {},
    'Okabe and Ito’s, safe for red-green color blindness': {
      destructive: '#d55e00',
      warning: '#f0e442',
      success: '#0072b2',
    },
    'all three the same hue': { destructive: '#cc3333', warning: '#cc3333', success: '#cc3333' },
    'three grays': { destructive: '#555555', warning: '#999999', success: '#bbbbbb' },
    'good alone, set to an orange': { success: 'oklch(0.7 0.15 60)' },
  }
  const marks = ['destructive', 'success', 'warning'] as const
  const words = ['destructive-foreground', 'success-foreground', 'warning-foreground'] as const
  const pageSurfaces = ['background', 'card', 'popover'] as const

  test('stay at least 45 degrees apart in hue, and reach 3 to 1 as marks and 4.5 to 1 as words', () => {
    const wrong: string[] = []
    for (const appearance of ['light', 'dark'] as const) {
      for (const background of backgrounds[appearance]) {
        for (const [setName, set] of Object.entries(statusSets)) {
          const theme: Theme = {
            version: 1,
            workingOut: 1,
            id: 'spread',
            name: 'Spread',
            seeds: { accent: '#3355cc', contrast: 50 },
            [appearance]: { seeds: { background }, colors: set },
          }
          const { colors } = resolveTheme(theme, appearance)
          const where = `${appearance} ${background}, ${setName}`
          for (const [index, one] of marks.entries()) {
            for (const other of marks.slice(index + 1)) {
              const apart = gap(hueOf(colors[one]).hue, hueOf(colors[other]).hue)
              if (apart < 44) wrong.push(`${one} and ${other} ${apart.toFixed(1)} apart, ${where}`)
            }
          }
          for (const [names, target] of [
            [marks, 3],
            [words, 4.5],
          ] as const) {
            for (const name of names) {
              for (const surface of pageSurfaces) {
                const reached = contrast(over(colors[name], colors[surface]), colors[surface])
                if (reached < target) wrong.push(`${name} ${reached.toFixed(2)} on ${surface}, ${where}`)
              }
            }
          }
        }
      }
    }
    expect(wrong).toEqual([])
  })
})
