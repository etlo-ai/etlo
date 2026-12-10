import { expect, test } from 'bun:test'
import {
  BUILT_IN_THEMES,
  COLOR_ROLES,
  CONTRAST,
  STOCK_THEME,
  readTheme,
  resolveTheme,
  windowColor,
  type ColorRole,
  type ColorRoleName,
  type DrawnRole,
} from './index'
import { sceneProblems } from './backdrop'
import { parseColor, toHex } from './color'
import {
  hexChannels,
  linearSrgb,
  oklabDistance,
  oklabFromLinearSrgb,
  wcagContrastRatio,
  type Rgb,
} from './testing/published-formulas'

function asHex(color: string) {
  return toHex(parseColor(color)!)
}

const APPEARANCES = ['light', 'dark'] as const

test('the stock look is the first built-in theme, and one made of seeds and its chart colors ships beside it', () => {
  expect(BUILT_IN_THEMES[0]).toBe(STOCK_THEME)

  const seedsOnly = BUILT_IN_THEMES.filter((theme) =>
    APPEARANCES.every((appearance) => {
      const set = Object.keys(theme[appearance]?.colors ?? { unset: 1 })
      return set.every((name) => /^chart-[1-5]$/.test(name))
    }),
  )
  expect(seedsOnly.map((theme) => theme.id)).toContain('clay')
})

test('every built-in theme has an id and a name of its own', () => {
  const ids = BUILT_IN_THEMES.map((theme) => theme.id)
  const names = BUILT_IN_THEMES.map((theme) => theme.name)
  expect(new Set(ids).size).toBe(ids.length)
  expect(new Set(names).size).toBe(names.length)
})

test('every built-in theme reads as anyone’s theme does, written to a file and back', () => {
  for (const theme of BUILT_IN_THEMES) {
    expect(readTheme(JSON.parse(JSON.stringify(theme)))).toEqual({ theme })
  }
})

test('no built-in theme draws a color that falls short of what its role is held to', () => {
  const short = BUILT_IN_THEMES.flatMap((theme) =>
    APPEARANCES.filter((appearance) => theme[appearance]).flatMap((appearance) =>
      resolveTheme(theme, appearance)
        .adjusted.filter((adjustment) => adjustment.reached < adjustment.target)
        .map((adjustment) => `${theme.id} ${appearance} ${adjustment.role}`),
    ),
  )
  expect(short).toEqual([])
})

test('every built-in theme but the stock look draws its charts in five colors of its own, as set', () => {
  const series = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'] as const
  const wrong = BUILT_IN_THEMES.filter((theme) => theme !== STOCK_THEME).flatMap((theme) =>
    APPEARANCES.filter((appearance) => theme[appearance]).flatMap((appearance) => {
      const set = theme[appearance]!.colors
      const unset = series.filter((name) => set[name] === undefined).map((name) => `${name} unset`)
      const theirs = series.map((name) => set[name])
      const stock = series.map((name) => STOCK_THEME[appearance]!.colors[name])
      const same = theirs.some((color, index) => color === stock[index]) ? ['a stock series'] : []
      const moved = resolveTheme(theme, appearance)
        .adjusted.filter((adjustment) => (series as readonly string[]).includes(adjustment.role))
        .map((adjustment) => `${adjustment.role} moved to ${adjustment.drawn}`)
      return [...unset, ...same, ...moved].map((problem) => `${theme.id} ${appearance}: ${problem}`)
    }),
  )
  expect(wrong).toEqual([])
})

test('a window opens in the color of the frame the page is set in, as a hex color', () => {
  expect(windowColor(resolveTheme(STOCK_THEME, 'light'))).toBe('#f6f8fa')
  expect(windowColor(resolveTheme(STOCK_THEME, 'dark'))).toBe('#0d0f12')

  const clay = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
  for (const appearance of APPEARANCES) {
    const resolved = resolveTheme(clay, appearance)
    expect(windowColor(resolved)).toBe(resolved.colors.sidebar)
    expect(windowColor(resolved)).not.toBe(windowColor(resolveTheme(STOCK_THEME, appearance)))
  }
})

function contrastOf(text: string, surface: string) {
  const alpha = text.length > 7 ? Number.parseInt(text.slice(7, 9), 16) / 255 : 1
  const under = hexChannels(surface)
  const drawn = hexChannels(text).map((channel, index) =>
    Math.round(channel * alpha + under[index]! * (1 - alpha)),
  ) as unknown as Rgb
  return wcagContrastRatio(drawn, under)
}

function heldToFullTextContrast(role: ColorRole): role is DrawnRole {
  return role.kind === 'text' && role.contrast === CONTRAST.text
}

function sitsOnAccent(role: DrawnRole) {
  return role.on.some((surface) => surface === 'primary' || surface === 'sidebar-primary')
}

function textContrasts(
  theme: (typeof BUILT_IN_THEMES)[number],
  appearance: 'light' | 'dark',
  moreContrast: boolean,
) {
  const { colors } = resolveTheme(theme, appearance, { moreContrast })
  const eightBitHex = (color: string) => (color.startsWith('#') ? color : asHex(color))
  const reached = new Map<string, number>()
  for (const role of COLOR_ROLES) {
    if (!heldToFullTextContrast(role) || sitsOnAccent(role)) continue
    for (const surface of role.on) {
      const name = `${role.name} on ${surface}`
      const on = colors[surface as keyof typeof colors]
      reached.set(name, contrastOf(eightBitHex(colors[role.name]), eightBitHex(on)))
    }
  }
  return reached
}

test('with "increase contrast" on in the system, every built-in theme’s text reads better than without', () => {
  const wrong: string[] = []
  for (const theme of BUILT_IN_THEMES) {
    for (const appearance of APPEARANCES.filter((one) => theme[one])) {
      const usual = textContrasts(theme, appearance, false)
      const more = textContrasts(theme, appearance, true)
      const lowest = (reached: Map<string, number>) => Math.min(...reached.values())
      if (lowest(more) <= lowest(usual)) {
        const at = [...usual].find(([, value]) => value === lowest(usual))?.[0]
        wrong.push(
          `${theme.id} ${appearance}: lowest ${lowest(usual).toFixed(2)} to ${lowest(more).toFixed(2)}, ${at}`,
        )
      }
      for (const [name, before] of usual) {
        if (more.get(name)! < before - 0.01) wrong.push(`${theme.id} ${appearance}: ${name} fell`)
      }
    }
  }
  expect(wrong).toEqual([])
})

const VIENOT_BRETTEL_MOLLON_1999 = {
  protanopia: [
    [0.11238, 0.88762, 0],
    [0.11238, 0.88762, 0],
    [0.00401, -0.00401, 1],
  ],
  deuteranopia: [
    [0.29275, 0.70725, 0],
    [0.29275, 0.70725, 0],
    [-0.02234, 0.02234, 1],
  ],
} as const

function apartFor(kind: keyof typeof VIENOT_BRETTEL_MOLLON_1999, one: string, other: string) {
  const seen = (hex: string) => {
    const rgb = linearSrgb(hexChannels(hex))
    const [r, g, b] = VIENOT_BRETTEL_MOLLON_1999[kind].map(
      (row) => row[0] * rgb[0] + row[1] * rgb[1] + row[2] * rgb[2],
    )
    return oklabFromLinearSrgb([r!, g!, b!])
  }
  return oklabDistance(seen(one), seen(other))
}

const SERIES = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'] as const
const TOLD_APART: (readonly [ColorRoleName, ColorRoleName])[] = [
  ['success', 'destructive'],
  ...SERIES.flatMap((one, index, all) => all.slice(index + 1).map((other) => [one, other] as const)),
]

function confusedPairs(theme: (typeof BUILT_IN_THEMES)[number], appearance: 'light' | 'dark') {
  const { colors } = resolveTheme(theme, appearance)
  const hex = (color: string) => (color.startsWith('#') ? color.slice(0, 7) : asHex(color))
  return TOLD_APART.filter(([one, other]) =>
    (['protanopia', 'deuteranopia'] as const).some(
      (kind) => apartFor(kind, hex(colors[one]), hex(colors[other])) < 0.08,
    ),
  ).map(([one, other]) => `${one} and ${other}`)
}

test('about five built-in themes, which differ in more than hue', () => {
  expect(BUILT_IN_THEMES.length).toBeGreaterThanOrEqual(5)
  expect(BUILT_IN_THEMES.filter((theme) => !theme.light && theme.dark).length).toBeGreaterThanOrEqual(1)
  expect(BUILT_IN_THEMES.filter((theme) => theme.seeds.contrast > 50).length).toBeGreaterThanOrEqual(1)
  expect(BUILT_IN_THEMES.filter((theme) => theme.seeds.contrast < 50).length).toBeGreaterThanOrEqual(1)
})

test('one built-in theme keeps good from bad and its series apart for red-green color blindness', () => {
  const safe = BUILT_IN_THEMES.filter((theme) =>
    APPEARANCES.every((appearance) => theme[appearance] && confusedPairs(theme, appearance).length === 0),
  )
  expect(safe.map((theme) => theme.id)).toEqual(['signal'])
})

test('the stock look’s green and red series are told apart by hue alone, which red-green color blindness loses', () => {
  expect(confusedPairs(STOCK_THEME, 'light')).toContain('chart-2 and chart-5')
})

test('every built-in theme’s scene stands still for reduced motion and loads nothing, as any scene must', () => {
  const scenes = BUILT_IN_THEMES.flatMap((theme) =>
    APPEARANCES.flatMap((appearance) => {
      const scene = theme[appearance]?.backdrop?.scene
      return scene === undefined ? [] : [{ name: `${theme.id} ${appearance}`, scene }]
    }),
  )
  expect(scenes.length).toBeGreaterThan(0)
  const problems = scenes.flatMap(({ name, scene }) =>
    sceneProblems(scene).map((problem) => `${name}: ${problem}`),
  )
  expect(problems).toEqual([])
})

test('every built-in theme draws popover-outline opaque and distinct from popover', () => {
  const wrong: string[] = []
  for (const theme of BUILT_IN_THEMES) {
    for (const appearance of APPEARANCES) {
      if (!theme[appearance]) continue
      const { colors } = resolveTheme(theme, appearance)
      const outline = colors['popover-outline']
      if (!/^#[0-9a-f]{6}$/.test(outline) || outline === colors.popover) {
        wrong.push(`${theme.id} ${appearance}: ${outline}`)
      }
    }
  }
  expect(wrong).toEqual([])
})
