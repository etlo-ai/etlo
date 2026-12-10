import { describe, expect, test } from 'bun:test'
import {
  COLOR_ROLES,
  CONTRAST,
  resolveTheme,
  type ColorRole,
  type ColorRoleName,
  type Theme,
  type ThemeAppearance,
} from './index'
import { parseColor } from './color'
import {
  clippedRgb,
  oklabOf,
  oklchChroma,
  oklchHueDegrees,
  wcagContrastRatio,
} from './testing/published-formulas'

const ROLES: readonly ColorRole[] = COLOR_ROLES

function seeded(seeds: { accent?: string; contrast?: number; light?: string; dark?: string } = {}): Theme {
  return {
    version: 1,
    workingOut: 1,
    id: 'seeded',
    name: 'Seeded',
    seeds: { accent: seeds.accent ?? '#c2603a', contrast: seeds.contrast ?? 50 },
    light: { seeds: { background: seeds.light ?? '#fbf7f1' }, colors: {} },
    dark: { seeds: { background: seeds.dark ?? '#1d1a17' }, colors: {} },
  }
}

type Rgb = readonly [number, number, number]

function channels(hex: string): { rgb: Rgb; alpha: number } {
  const at = (index: number) => Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16)
  return { rgb: [at(0), at(1), at(2)], alpha: hex.length === 9 ? at(3) / 255 : 1 }
}

function over(hex: string, surface: string): Rgb {
  const { rgb, alpha } = channels(hex)
  const under = channels(surface).rgb
  return rgb.map((channel, index) =>
    Math.round(channel * alpha + under[index]! * (1 - alpha)),
  ) as unknown as Rgb
}

const contrast = wcagContrastRatio

function oklch(rgb: Rgb) {
  const lab = oklabOf(rgb)
  return { l: lab.l, c: oklchChroma(lab), h: oklchHueDegrees(lab) }
}

function hexOf(rgb: Rgb) {
  return `#${rgb.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

function lowestContrast(role: ColorRole, colors: Record<ColorRoleName, string>) {
  if (role.kind === 'surface') return Infinity
  const drawn = colors[role.name as ColorRoleName]
  return Math.min(
    ...role.on.map((name) => {
      const surface = colors[name as ColorRoleName]
      return contrast(over(drawn, surface), channels(surface).rgb)
    }),
  )
}

describe('a theme made of seeds alone', () => {
  test('gives every color role a color, each the 8-bit color drawn', () => {
    for (const appearance of ['light', 'dark'] as const) {
      const { colors } = resolveTheme(seeded(), appearance)

      expect(Object.keys(colors).sort()).toEqual(ROLES.map((role) => role.name).sort())
      const notHex = Object.entries(colors).filter(([, color]) => !/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(color))
      expect(notHex).toEqual([])
    }
  })

  test('draws the page in the background seed and what is pressed in the accent, as picked', () => {
    const theme = seeded({ accent: '#c2603a', light: '#fbf7f1', dark: '#1d1a17' })

    expect(resolveTheme(theme, 'light').colors.background).toBe('#fbf7f1')
    expect(resolveTheme(theme, 'dark').colors.background).toBe('#1d1a17')
    expect(resolveTheme(theme, 'light').colors.primary).toBe('#c2603a')
    expect(resolveTheme(theme, 'dark').colors.primary).toBe('#c2603a')
    expect(resolveTheme(theme, 'light').colors.ring).toBe('#c2603a')
  })

  test('a variant’s own accent is drawn in that variant only', () => {
    const theme = seeded({ accent: '#c2603a' })
    theme.dark = { seeds: { background: '#1d1a17', accent: '#e08a5e' }, colors: {} }

    expect(resolveTheme(theme, 'dark').colors.primary).toBe('#e08a5e')
    expect(resolveTheme(theme, 'light').colors.primary).toBe('#c2603a')
  })

  test('a role set by hand is drawn as set, and the others are still worked out', () => {
    const theme = seeded()
    theme.light = { seeds: { background: '#fbf7f1' }, colors: { card: 'oklch(0.98 0.01 80)' } }

    const { colors } = resolveTheme(theme, 'light')

    expect(colors.card).toBe('oklch(0.98 0.01 80)')
    expect(colors.sidebar).toBe(resolveTheme(seeded(), 'light').colors.sidebar)
  })

  test('a surface set by hand out of the screen’s range is drawn as the hex it was measured as', () => {
    const theme = seeded()
    theme.light = { seeds: { background: '#fbf7f1' }, colors: { card: 'oklch(0.99 0.01 80)' } }

    const { colors } = resolveTheme(theme, 'light')

    expect(colors.card).toBe('#fffbf5')
    expect(hexOf(clippedRgb(parseColor('oklch(0.99 0.01 80)')!))).toBe('#fffbf4')
    expect(
      lowestContrast(
        COLOR_ROLES.find((role) => role.name === 'card-foreground')!,
        colors,
      ),
    ).toBeGreaterThanOrEqual(4.5)
  })

  test('surfaces keep the background’s hue: a warm page has a warm sidebar and warm fills', () => {
    const { colors } = resolveTheme(seeded({ light: '#fbf3e6' }), 'light')

    for (const name of ['sidebar', 'muted', 'secondary', 'accent', 'sidebar-accent'] as const) {
      const [r, , b] = channels(colors[name]).rgb
      expect({ name, warm: r > b + 8 }).toEqual({ name, warm: true })
    }
  })

  test('surfaces are told apart from the page they lie on, in a light and a dark variant', () => {
    for (const appearance of ['light', 'dark'] as const) {
      const { colors } = resolveTheme(seeded(), appearance)

      for (const name of ['sidebar', 'muted', 'accent', 'sidebar-accent'] as const) {
        expect({ appearance, name, same: colors[name] === colors.background }).toEqual({
          appearance,
          name,
          same: false,
        })
      }
    }
  })

  test('text is dark on a light page and light on a dark one, wherever the variant is', () => {
    const light = resolveTheme(seeded(), 'light').colors
    const dark = resolveTheme(seeded(), 'dark').colors
    const swapped = resolveTheme(seeded({ light: '#1d1a17' }), 'light').colors

    expect(oklch(channels(light.foreground).rgb).l).toBeLessThan(0.3)
    expect(oklch(channels(dark.foreground).rgb).l).toBeGreaterThan(0.85)
    expect(oklch(channels(swapped.foreground).rgb).l).toBeGreaterThan(0.85)
    expect(oklch(channels(swapped['muted-foreground']).rgb).l).toBeGreaterThan(0.6)
  })

  test('the text on the accent is the end that reads on it: dark on a pale accent, light on a deep one', () => {
    const pale = resolveTheme(seeded({ accent: '#ffe08a' }), 'light').colors
    const deep = resolveTheme(seeded({ accent: '#3b2a8c' }), 'light').colors

    expect(oklch(channels(pale['primary-foreground']).rgb).l).toBeLessThan(0.3)
    expect(oklch(channels(deep['primary-foreground']).rgb).l).toBeGreaterThan(0.85)
  })

  test('an accent no screen can show is drawn at its own lightness and hue, with less chroma', () => {
    const { colors } = resolveTheme(seeded({ accent: 'oklch(0.6 0.4 145)' }), 'light')

    const drawn = oklch(channels(colors.primary).rgb)
    expect(drawn.l).toBeCloseTo(0.6, 2)
    expect(Math.abs(drawn.h - 145)).toBeLessThan(1.5)
    expect(drawn.c).toBeLessThan(0.3)
    expect(drawn.c).toBeGreaterThan(0.15)
  })
})

function spreadOfSeeds() {
  const accents = [
    '#000000',
    '#ffffff',
    '#808080',
    'oklch(0.25 0.08 0)',
    'oklch(0.45 0.2 60)',
    'oklch(0.62 0.19 150)',
    'oklch(0.75 0.4 240)',
    'oklch(0.92 0.1 300)',
  ]

  const backgrounds: Record<ThemeAppearance, string[]> = { light: ['#ffffff'], dark: ['#000000'] }
  for (const hue of [20, 150, 280]) {
    for (const chroma of [0, 0.05, 0.12]) {
      for (const lightness of [0.99, 0.9, 0.82]) {
        backgrounds.light.push(`oklch(${lightness} ${chroma} ${hue})`)
      }
      for (const lightness of [0.1, 0.22, 0.3]) {
        backgrounds.dark.push(`oklch(${lightness} ${chroma} ${hue})`)
      }
      if (hue !== 20 || (chroma !== 0 && chroma !== 0.12)) continue
      for (const lightness of [0.45, 0.62]) {
        backgrounds.light.push(`oklch(${lightness} ${chroma} ${hue})`)
        backgrounds.dark.push(`oklch(${lightness} ${chroma} ${hue})`)
      }
    }
  }
  return { accents, backgrounds }
}

const ACCENT_STRIDE = 4

function accentsMeetingPage(accents: readonly string[], page: number) {
  return accents.filter((_, at) => at % ACCENT_STRIDE === page % ACCENT_STRIDE)
}

function clearlyLightOrDark(background: string) {
  const lightness = Number(/^oklch\(([\d.]+)/.exec(background)?.[1] ?? (background === '#ffffff' ? 1 : 0))
  return lightness >= 0.9 || lightness <= 0.22
}

describe('across a wide spread of seeds, light and dark', () => {
  const { accents, backgrounds } = spreadOfSeeds()
  const textRoles = ROLES.filter((role) => role.kind === 'text')

  test('every text role reaches 4.5:1 on every surface and higher contrast raises it to 7:1 on clearly light/dark pages', () => {
    const short: string[] = []
    const wrong: string[] = []
    let themes = 0
    for (const appearance of ['light', 'dark'] as const) {
      for (const [index, background] of backgrounds[appearance].entries()) {
        for (const accent of accentsMeetingPage(accents, index)) {
          themes++
          const usual = resolveTheme(seeded({ accent, [appearance]: background }), appearance).colors
          for (const role of ROLES) {
            if (role.kind === 'surface') continue
            const reached = lowestContrast(role, usual)
            if (reached < role.contrast) {
              short.push(`${role.name} reaches ${reached.toFixed(2)} on ${background} with ${accent}`)
            }
          }
          if (accent !== accents[index % accents.length]) continue
          const high = resolveTheme(
            seeded({ accent, contrast: 100, [appearance]: background }),
            appearance,
          ).colors
          for (const role of textRoles) {
            if (role.kind !== 'text' || role.on.length === 0) continue
            const [before, after] = [lowestContrast(role, usual), lowestContrast(role, high)]
            const where = `${role.name} on ${background} with ${accent}: ${before.toFixed(2)} to ${after.toFixed(2)}`
            if (after < before - 0.005) wrong.push(`lower, ${where}`)
            const onAccent = role.on.some((name) => name === 'primary' || name === 'sidebar-primary')
            if (role.contrast === CONTRAST.text && !onAccent && clearlyLightOrDark(background) && after < 7) {
              wrong.push(`under 7, ${where}`)
            }
          }
        }
      }
    }
    expect(themes).toBeGreaterThan(100)
    expect(short).toEqual([])
    expect(wrong).toEqual([])
  })

  test('a contrast seed under the usual one softens text without taking it under 4.5 to 1', () => {
    const usual = resolveTheme(seeded(), 'light').colors
    const soft = resolveTheme(seeded({ contrast: 0 }), 'light').colors

    expect(oklch(channels(soft.foreground).rgb).l).toBeGreaterThan(oklch(channels(usual.foreground).rgb).l)
    for (const role of textRoles) {
      if (role.kind === 'text') expect(lowestContrast(role, soft)).toBeGreaterThanOrEqual(role.contrast)
    }
  })
})
