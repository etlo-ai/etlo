import { describe, expect, test } from 'bun:test'
import { parseColor, toRgb, type Rgb } from './color'
import {
  COLOR_ROLES,
  CONTRAST,
  STOCK_THEME,
  cssVariables,
  resolveTheme,
  type ColorRoleName,
  type Theme,
} from './index'
import {
  clippedRgb,
  hexChannels,
  oklabDistance,
  oklabOf,
  wcagContrastRatio,
} from './testing/published-formulas'

function lightTheme(colors: Partial<Record<ColorRoleName, string>>): Theme {
  const stock = STOCK_THEME.light!
  return { ...STOCK_THEME, id: 'test', light: { ...stock, colors: { ...stock.colors, ...colors } } }
}

const FOREGROUND_ON = COLOR_ROLES.find((role) => role.name === 'foreground')!.on as readonly ColorRoleName[]

function pageSurfaces(color: string): Partial<Record<ColorRoleName, string>> {
  return Object.fromEntries(FOREGROUND_ON.map((surface) => [surface, color]))
}

function contrast(one: string, other: string) {
  return wcagContrastRatio(hexChannels(one), hexChannels(other))
}

function reachedOn(rgb: Rgb, { surface = '#ffffff', alpha = 1 } = {}) {
  const under = hexChannels(surface)
  const mixed = rgb.map((channel, index) => Math.round(channel * alpha + under[index]! * (1 - alpha)))
  return wcagContrastRatio(mixed as unknown as Rgb, under)
}

function atEightBitOpacity(alpha: number) {
  return Math.round(alpha * 255) / 255
}

function drawnOver(text: string, surface = '#ffffff') {
  const color = parseColor(text)!
  const under = hexChannels(surface)
  const mixed = clippedRgb(color).map((channel, index) =>
    Math.round(channel * color.alpha + under[index]! * (1 - color.alpha)),
  )
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

function oklabDistanceOf(one: string, other: string) {
  return oklabDistance(oklabOf(hexChannels(one)), oklabOf(hexChannels(other)))
}

describe('the stock theme', () => {
  test('draws the stock look’s colors, light and dark', () => {
    const light = resolveTheme(STOCK_THEME, 'light').colors
    const dark = resolveTheme(STOCK_THEME, 'dark').colors

    expect(light.card).toBe('#ffffff')
    expect(dark.card).toBe('#1c1f24')
    expect(light['muted-foreground']).toBe('#656d76')
    expect(dark['muted-foreground']).toBe('#969da8')
    expect(light.border).toBe('#e4e5e5')
    expect(dark.border).toBe('oklch(1 0 0 / 10%)')
    expect(light['chart-1']).toBe('#216ee1')
    expect(dark['chart-1']).toBe('#5a9cff')
    expect(light.success).toBe('#1a7f37')
    expect(dark.success).toBe('oklch(0.696 0.17 162.48)')
  })

  test('gives every color role a color', () => {
    for (const appearance of ['light', 'dark'] as const) {
      const { colors } = resolveTheme(STOCK_THEME, appearance)
      expect(Object.keys(colors).sort()).toEqual(COLOR_ROLES.map((role) => role.name).sort())
    }
  })

  test('has no color the solver moves', () => {
    expect(resolveTheme(STOCK_THEME, 'light').adjusted).toEqual([])
    expect(resolveTheme(STOCK_THEME, 'dark').adjusted).toEqual([])
  })

  test('reaches every row’s own contrast, though every one of its colors is set by hand', () => {
    const short: string[] = []
    for (const appearance of ['light', 'dark'] as const) {
      const { colors } = resolveTheme(STOCK_THEME, appearance)
      for (const role of COLOR_ROLES) {
        if (role.kind === 'surface' || role.contrast <= CONTRAST.asPicked) continue
        for (const name of role.on) {
          const surface = drawnOver(colors[name])
          const reached = contrast(drawnOver(colors[role.name], surface), surface)
          if (reached < role.contrast) {
            short.push(`${appearance} ${role.name} ${reached.toFixed(2)} on ${name}`)
          }
        }
      }
    }
    expect(short).toEqual([])
  })
})

describe('text that would not read', () => {
  test('is moved in lightness only as far as it takes, and listed', () => {
    expect(contrast('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5)
    expect(contrast('#777777', '#ffffff')).toBeLessThan(4.5)
    const resolved = resolveTheme(lightTheme({ ...pageSurfaces('#ffffff'), foreground: '#777777' }), 'light')

    expect(resolved.colors.foreground).toBe('#767676')
    expect(resolved.adjusted).toEqual([
      {
        role: 'foreground',
        picked: '#777777',
        drawn: '#767676',
        target: 4.5,
        reached: expect.any(Number),
        shortOn: 'background',
        tooCloseTo: undefined,
      },
    ])
    expect(resolved.adjusted[0]?.reached).toBeCloseTo(contrast('#767676', '#ffffff'), 5)
  })

  test('names the surface it fell shortest on: the one it had to read on', () => {
    const surfaces = { ...pageSurfaces('#ffffff'), background: '#303030', muted: '#e0e0e0' }
    const onEach = ['#303030', '#ffffff', '#e0e0e0'].map((surface) => contrast('#949494', surface))
    expect(Math.max(...onEach)).toBeLessThan(4.5)
    expect(Math.min(...onEach)).toBe(contrast('#949494', surfaces.muted))
    const resolved = resolveTheme(lightTheme({ ...surfaces, foreground: '#949494' }), 'light')

    expect(resolved.adjusted[0]).toEqual(expect.objectContaining({ role: 'foreground', shortOn: 'muted' }))
  })

  test('names no surface when it read on all of them and was moved only to be told apart', () => {
    const resolved = resolveTheme(lightTheme({ 'chart-1': '#216ee1', 'chart-2': '#2a72dd' }), 'light')

    expect(resolved.adjusted).toContainEqual(
      expect.objectContaining({ role: 'chart-2', tooCloseTo: 'chart-1', shortOn: undefined }),
    )
  })

  test('is drawn as picked when it already reads', () => {
    const resolved = resolveTheme(lightTheme({ ...pageSurfaces('#ffffff'), foreground: '#767676' }), 'light')

    expect(resolved.colors.foreground).toBe('#767676')
    expect(resolved.adjusted).toEqual([])
  })

  test('a color out of the screen’s range is drawn as the 8-bit color it was measured as', () => {
    const picked = parseColor('oklch(0.47 0.4 200)')!
    expect(reachedOn(clippedRgb(picked))).toBeLessThan(4.5)
    expect(reachedOn(toRgb(picked))).toBeGreaterThan(4.5)
    const resolved = resolveTheme(
      lightTheme({ ...pageSurfaces('#ffffff'), foreground: 'oklch(0.47 0.4 200)' }),
      'light',
    )

    expect(resolved.colors.foreground).toMatch(/^#[0-9a-f]{6}$/)
    expect(contrast(resolved.colors.foreground, '#ffffff')).toBeGreaterThan(4.5)
    expect(resolved.adjusted).toEqual([])
  })

  test('one out of range with an opacity reads at the 8-bit opacity it is written with', () => {
    const picked = parseColor('oklch(0.258 0.4 200 / 0.6174)')!
    expect(reachedOn(toRgb(picked), { alpha: picked.alpha })).toBeGreaterThanOrEqual(4.5)
    expect(reachedOn(toRgb(picked), { alpha: atEightBitOpacity(picked.alpha) })).toBeLessThan(4.5)
    const resolved = resolveTheme(
      lightTheme({ ...pageSurfaces('#ffffff'), foreground: 'oklch(0.258 0.4 200 / 0.6174)' }),
      'light',
    )

    expect(resolved.colors.foreground).toMatch(/^#[0-9a-f]{8}$/)
    expect(contrast(drawnOver(resolved.colors.foreground), '#ffffff')).toBeGreaterThanOrEqual(4.5)
  })

  test('one turned apart from another series reads at the 8-bit opacity it is written with', () => {
    const resolved = resolveTheme(
      lightTheme({
        ...pageSurfaces('#ffffff'),
        sidebar: '#ffffff',
        success: 'oklch(0.467 0.02 145 / 0.6490)',
      }),
      'light',
    )

    expect(contrast(drawnOver(resolved.colors.success), '#ffffff')).toBeGreaterThanOrEqual(3)
  })

  test('one kept as written because it is the stock look’s is measured as a browser clips it', () => {
    const stockGoal = parseColor(STOCK_THEME.dark!.colors['chart-goal']!)!
    expect(reachedOn(toRgb(stockGoal), { surface: '#565656' })).toBeGreaterThanOrEqual(3)
    expect(reachedOn(clippedRgb(stockGoal), { surface: '#565656' })).toBeLessThan(3)
    const resolved = resolveTheme(
      {
        ...STOCK_THEME,
        dark: { ...STOCK_THEME.dark!, colors: { ...STOCK_THEME.dark!.colors, card: '#565656' } },
      },
      'dark',
    )

    expect(contrast(drawnOver(resolved.colors['chart-goal'], '#565656'), '#565656')).toBeGreaterThanOrEqual(3)
    expect(resolved.adjusted.map((role) => role.role)).toContain('chart-goal')
  })

  test('reads on every surface it sits on, not only the first', () => {
    const surfaces = { ...pageSurfaces('#ffffff'), muted: '#d0d0d0' }
    const resolved = resolveTheme(lightTheme({ ...surfaces, foreground: '#767676' }), 'light')

    for (const surface of Object.values(surfaces)) {
      expect(contrast(resolved.colors.foreground, surface)).toBeGreaterThanOrEqual(4.5)
    }
  })

  test('keeps its hue: a pale red becomes a deeper red', () => {
    const resolved = resolveTheme(lightTheme({ ...pageSurfaces('#ffffff'), foreground: '#ff9999' }), 'light')

    const drawn = resolved.colors.foreground
    const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(drawn.slice(at, at + 2), 16)) as [
      number,
      number,
      number,
    ]
    expect(contrast(drawn, '#ffffff')).toBeGreaterThanOrEqual(4.5)
    expect(r).toBeGreaterThan(g + 60)
    expect(Math.abs(g - b)).toBeLessThan(40)
  })

  test('is moved lighter on a dark surface', () => {
    const resolved = resolveTheme(lightTheme({ ...pageSurfaces('#101010'), foreground: '#333333' }), 'light')

    expect(contrast(resolved.colors.foreground, '#101010')).toBeGreaterThanOrEqual(4.5)
  })

  test('that no lightness can make read is drawn as near as it gets, and says what it reached', () => {
    const surfaces = { ...pageSurfaces('#ffffff'), background: '#000000', popover: '#808080' }
    const resolved = resolveTheme(lightTheme({ ...surfaces, foreground: '#777777' }), 'light')

    const [adjustment] = resolved.adjusted
    const lowest = (color: string) =>
      Math.min(...Object.values(surfaces).map((surface) => contrast(color, surface)))
    expect(adjustment?.role).toBe('foreground')
    expect(adjustment?.reached).toBeLessThan(4.5)
    expect(adjustment?.reached).toBeCloseTo(lowest(resolved.colors.foreground), 5)
    expect(lowest(resolved.colors.foreground)).toBeGreaterThan(lowest('#777777'))
  })
})

test('text between two mid grays, where neither black nor white reads, is drawn black: the nearer of the two', () => {
  const surfaces = { ...pageSurfaces('#909090'), background: '#707070' }
  const resolved = resolveTheme(lightTheme({ ...surfaces, foreground: '#777777' }), 'light')

  expect(resolved.colors.foreground).toBe('#000000')
  expect(resolved.adjusted[0]?.reached).toBeCloseTo(contrast('#000000', '#707070'), 5)
})

describe('what is not text', () => {
  test('a surface is drawn as picked, whatever lies on it', () => {
    const resolved = resolveTheme(lightTheme({ card: '#ff00ff' }), 'light')

    expect(resolved.colors.card).toBe('#ff00ff')
    expect(resolved.adjusted.map((adjustment) => adjustment.role)).not.toContain('card')
  })

  test('a chart’s series reaches 3 to 1 on the card', () => {
    const resolved = resolveTheme(lightTheme({ card: '#ffffff', 'chart-1': '#ffff00' }), 'light')

    expect(contrast(resolved.colors['chart-1'], '#ffffff')).toBeGreaterThanOrEqual(3)
    expect(resolved.adjusted).toContainEqual(
      expect.objectContaining({ role: 'chart-1', picked: '#ffff00', target: 3 }),
    )
  })

  test('a chart color set by hand too near the one before it is moved apart in lightness, and listed', () => {
    const resolved = resolveTheme(lightTheme({ 'chart-1': '#216ee1', 'chart-2': '#2a72dd' }), 'light')
    const drawn = resolved.colors['chart-2']

    expect(drawn).not.toBe('#2a72dd')
    expect(oklabDistanceOf(drawn, resolved.colors['chart-1'])).toBeGreaterThanOrEqual(0.15)
    expect(contrast(drawn, '#ffffff')).toBeGreaterThanOrEqual(3)
    expect(resolved.adjusted).toContainEqual(
      expect.objectContaining({ role: 'chart-2', picked: '#2a72dd', drawn, tooCloseTo: 'chart-1' }),
    )
  })

  test('chart colors set by hand that are told apart are drawn as set', () => {
    const colors = {
      'chart-1': '#0b5394',
      'chart-2': '#cc0000',
      'chart-3': '#38761d',
      'chart-4': '#a64d79',
      'chart-5': '#00838f',
    }
    const resolved = resolveTheme(lightTheme(colors), 'light')

    for (const [role, color] of Object.entries(colors)) {
      expect(resolved.colors[role as ColorRoleName]).toBe(color)
    }
    expect(resolved.adjusted).toEqual([])
  })

  test('a role moved only to read says it was too near no other', () => {
    const resolved = resolveTheme(lightTheme({ card: '#ffffff', 'chart-1': '#ffff00' }), 'light')

    expect(resolved.adjusted).toContainEqual(
      expect.objectContaining({ role: 'chart-1', tooCloseTo: undefined }),
    )
  })

  test('a border is drawn as picked, however faint', () => {
    const resolved = resolveTheme(lightTheme({ background: '#ffffff', border: '#fefefe' }), 'light')

    expect(resolved.colors.border).toBe('#fefefe')
    expect(resolved.adjusted).toEqual([])
  })
})

describe('a theme that leaves something out', () => {
  test('a role it does not set is worked out from its seeds, not taken from the stock look', () => {
    const theme: Theme = {
      ...STOCK_THEME,
      id: 'test',
      light: { seeds: { background: '#fff8f0' }, colors: { card: '#ffffff' } },
    }

    const { colors } = resolveTheme(theme, 'light')

    expect(colors.card).toBe('#ffffff')
    expect(colors.background).toBe('#fff8f0')
    expect(colors.foreground).not.toBe('#1f2328')
  })

  test('an appearance it has no variant for is drawn in the stock look, which its contrast seed has no say over', () => {
    const lightOnly: Theme = {
      ...STOCK_THEME,
      id: 'test',
      seeds: { accent: '#b4532f', contrast: 100 },
      light: { seeds: { background: '#fff8f0' }, colors: { card: '#ffffff' } },
      dark: undefined,
    }

    expect(resolveTheme(lightOnly, 'dark')).toEqual(resolveTheme(STOCK_THEME, 'dark'))
  })
})

test('the resolved colors are named as the CSS variables the app draws with', () => {
  const variables = cssVariables(resolveTheme(STOCK_THEME, 'dark'))

  expect(variables['--card']).toBe('#1c1f24')
  expect(variables['--muted-foreground']).toBe('#969da8')
  for (const role of COLOR_ROLES) expect(variables[`--${role.name}`]).toBeDefined()
})

describe('code', () => {
  const codeRoles = COLOR_ROLES.filter((role) => role.name.startsWith('code-'))

  test('every code color is drawn on the code surface and worked out to 4.5 to 1 there', () => {
    expect(COLOR_ROLES.find((role) => role.name === 'code')?.kind).toBe('surface')
    expect(codeRoles.map((role): string => role.name).sort()).toEqual(
      [
        'code-comment',
        'code-foreground',
        'code-function',
        'code-invalid',
        'code-keyword',
        'code-number',
        'code-string',
        'code-tag',
        'code-variable',
      ].sort(),
    )
    for (const role of codeRoles) {
      expect(role).toMatchObject({ kind: 'text', on: ['code'], contrast: 4.5 })
    }
  })

  test('the stock look draws GitHub’s colors on a white code surface in light and a dark gray one in dark', () => {
    const light = resolveTheme(STOCK_THEME, 'light').colors
    const dark = resolveTheme(STOCK_THEME, 'dark').colors

    expect([light.code, light['code-foreground'], light['code-keyword'], light['code-comment']]).toEqual([
      '#ffffff',
      '#1f2328',
      '#cf222e',
      '#6e7781',
    ])
    expect([dark.code, dark['code-foreground'], dark['code-string'], dark['code-comment']]).toEqual([
      '#151515',
      '#e1e4e8',
      '#9ecbff',
      '#76808a',
    ])
  })

  test('a comment reads at 4.5 to 1 like any text: one set dim by hand is drawn readable and listed', () => {
    expect(contrast('#6a737d', '#151515')).toBeLessThan(4.5)
    const dim: Theme = {
      ...STOCK_THEME,
      id: 'test',
      dark: { seeds: { background: '#101010' }, colors: { code: '#151515', 'code-comment': '#6a737d' } },
    }
    const drawn = resolveTheme(dim, 'dark')
    expect(contrast(drawn.colors['code-comment'], '#151515')).toBeGreaterThanOrEqual(4.5)
    expect(contrast(drawn.colors['code-comment'], '#151515')).toBeLessThan(4.6)
    expect(drawn.adjusted.find((adjusted) => adjusted.role === 'code-comment')).toMatchObject({
      picked: '#6a737d',
      target: 4.5,
      shortOn: 'code',
    })

    const seeded: Theme = {
      ...STOCK_THEME,
      id: 'test',
      dark: { seeds: { background: '#101010' }, colors: {} },
    }
    const { colors } = resolveTheme(seeded, 'dark')
    expect(contrast(colors['code-comment'], colors.code)).toBeGreaterThanOrEqual(4.5)
  })

  test('a seeded theme draws each code color in its own hue, and dark text on a light code surface', () => {
    const seeded: Theme = {
      ...STOCK_THEME,
      id: 'test',
      light: { seeds: { background: '#fbf7f1' }, colors: {} },
    }
    const { colors } = resolveTheme(seeded, 'light')

    const hues = ['code-keyword', 'code-string', 'code-number', 'code-function', 'code-tag'] as const
    expect(new Set(hues.map((role) => colors[role])).size).toBe(hues.length)
    for (const role of codeRoles) {
      expect(contrast(colors[role.name as ColorRoleName], colors.code)).toBeGreaterThanOrEqual(4.5)
    }
    expect(contrast(colors['code-foreground'], '#000000')).toBeLessThan(contrast(colors.code, '#000000'))
  })
})

describe('fonts and the corner radius', () => {
  const STOCK_INTERFACE = 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif'
  const STOCK_CODE = 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace'

  test('the stock theme draws today’s fonts and radius', () => {
    const resolved = resolveTheme(STOCK_THEME, 'light')
    expect(resolved.fonts).toEqual({
      interface: { from: 'stock', family: STOCK_INTERFACE },
      code: { from: 'stock', family: STOCK_CODE },
      heading: { from: 'stock', family: STOCK_INTERFACE },
    })
    expect(resolved.radius).toBe(10)
    expect(cssVariables(resolved)).toMatchObject({
      '--font-interface': STOCK_INTERFACE,
      '--font-code': STOCK_CODE,
      '--font-headings': STOCK_INTERFACE,
      '--radius': '0.625rem',
    })
  })

  test('a bundled font is drawn from the app’s own files, with the stock font behind it', () => {
    const theme = { ...STOCK_THEME, fonts: { interface: 'Source Serif 4', code: 'JetBrains Mono' } }
    const { fonts } = resolveTheme(theme, 'dark', { installed: () => false })
    expect(fonts.interface).toEqual({
      named: 'Source Serif 4',
      from: 'bundled',
      family: `"Source Serif 4", ${STOCK_INTERFACE}`,
    })
    expect(fonts.code).toEqual({
      named: 'JetBrains Mono',
      from: 'bundled',
      family: `"JetBrains Mono", ${STOCK_CODE}`,
    })
  })

  test('a font on the machine is drawn when it is installed', () => {
    const theme = { ...STOCK_THEME, fonts: { interface: 'Iowan Old Style' } }
    const { fonts } = resolveTheme(theme, 'light', { installed: (name) => name === 'Iowan Old Style' })
    expect(fonts.interface).toEqual({
      named: 'Iowan Old Style',
      from: 'installed',
      family: `"Iowan Old Style", ${STOCK_INTERFACE}`,
    })
  })

  test('a named font that isn’t installed falls back to the stock font, and the result says so', () => {
    const theme = { ...STOCK_THEME, fonts: { interface: 'Iowan Old Style', code: 'Berkeley Mono' } }
    const { fonts } = resolveTheme(theme, 'light', { installed: () => false })
    expect(fonts).toEqual({
      interface: { named: 'Iowan Old Style', from: 'missing', family: STOCK_INTERFACE },
      code: { named: 'Berkeley Mono', from: 'missing', family: STOCK_CODE },
      heading: { from: 'stock', family: STOCK_INTERFACE },
    })
  })

  test('headings follow the interface font unless the theme names one, and a heading font falls back to it', () => {
    const serif = `"Source Serif 4", ${STOCK_INTERFACE}`
    const following = resolveTheme({ ...STOCK_THEME, fonts: { interface: 'Source Serif 4' } }, 'light')
    expect(following.fonts.heading).toEqual({ from: 'stock', family: serif })
    expect(cssVariables(following)['--font-headings']).toBe(serif)

    const named = { ...STOCK_THEME, fonts: { interface: 'Source Serif 4', heading: 'Fraunces' } }
    expect(resolveTheme(named, 'light').fonts.heading).toEqual({
      named: 'Fraunces',
      from: 'bundled',
      family: `"Fraunces", ${serif}`,
    })
    const missing = { ...STOCK_THEME, fonts: { interface: 'Source Serif 4', heading: 'Cooper Black' } }
    expect(resolveTheme(missing, 'light', { installed: () => false }).fonts.heading).toEqual({
      named: 'Cooper Black',
      from: 'missing',
      family: serif,
    })
  })

  test('where nothing can tell what is installed, a named font is drawn with the stock font behind it', () => {
    const theme = { ...STOCK_THEME, fonts: { code: 'Berkeley Mono' } }
    expect(resolveTheme(theme, 'light').fonts.code).toEqual({
      named: 'Berkeley Mono',
      from: 'installed',
      family: `"Berkeley Mono", ${STOCK_CODE}`,
    })
  })

  test('the radius is the theme’s in both appearances, and square corners are 0', () => {
    const square = { ...STOCK_THEME, radius: 0 }
    for (const appearance of ['light', 'dark'] as const) {
      const resolved = resolveTheme(square, appearance)
      expect(resolved.radius).toBe(0)
      expect(cssVariables(resolved)['--radius']).toBe('0rem')
    }
    expect(cssVariables(resolveTheme({ ...STOCK_THEME, radius: 4 }, 'light'))['--radius']).toBe('0.25rem')
  })
})
