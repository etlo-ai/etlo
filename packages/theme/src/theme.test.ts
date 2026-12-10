import { describe, expect, test } from 'bun:test'
import { parseColor } from './color'
import { STOCK_THEME, isThemeId, readTheme, resolveTheme, type Theme } from './index'

function variant(colors: Record<string, unknown> = {}, seeds: Record<string, unknown> = {}) {
  return { seeds: { background: '#fbf7f1', ...seeds }, colors }
}

function themeFile(changes: Record<string, unknown> = {}) {
  return {
    version: 1,
    workingOut: 1,
    id: 'warm-paper',
    name: 'Warm paper',
    seeds: { accent: '#c2603a', contrast: 50 },
    light: variant({ card: '#fff8f0' }),
    ...changes,
  }
}

function wrongKeys(value: unknown) {
  const reading = readTheme(value)
  return 'problems' in reading ? reading.problems.map((problem) => problem.key) : []
}

describe('reading a theme', () => {
  test('gives the theme a file holds', () => {
    const theme: Theme = {
      version: 1,
      workingOut: 1,
      id: 'warm-paper',
      name: 'Warm paper',
      seeds: { accent: '#c2603a', contrast: 50 },
      light: { seeds: { background: '#fbf7f1' }, colors: { card: '#fff8f0' } },
    }
    expect(readTheme(themeFile())).toEqual({ theme })
  })

  test('reads the stock theme as written to a file: a built-in is in the shape anyone’s is', () => {
    expect(readTheme(JSON.parse(JSON.stringify(STOCK_THEME)))).toEqual({ theme: STOCK_THEME })
  })

  test('reads a theme with only a dark variant', () => {
    const dark = { seeds: { background: '#1d1a17' }, colors: {} }
    expect(readTheme(themeFile({ light: undefined, dark }))).toEqual({
      theme: expect.objectContaining({ id: 'warm-paper', dark }),
    })
    expect(readTheme(themeFile({ light: undefined, dark }))).not.toEqual({
      theme: expect.objectContaining({ light: expect.anything() }),
    })
  })

  test('reads a theme made of seeds alone, with an accent of its own for one variant', () => {
    const file = themeFile({
      seeds: { accent: 'oklch(0.62 0.19 250)', contrast: 72.5 },
      light: { seeds: { background: '#ffffff' }, colors: {} },
      dark: { seeds: { background: 'oklch(0.2 0.02 250)', accent: '#7fb0ff' }, colors: {} },
    })
    expect(readTheme(file)).toEqual({ theme: file })
  })

  test('reads the colors a theme can hold: hex, with or without opacity, and oklch()', () => {
    const colors = {
      card: '#FFF',
      border: '#ffffff1a',
      ring: 'oklch(62% 0.19 250 / 0.5)',
      foreground: 'oklch(0.2 0 0)',
      muted: 'oklch(0.965 0 none)',
    }
    expect(readTheme(themeFile({ light: variant(colors) }))).toEqual({
      theme: expect.objectContaining({ light: variant(colors) }),
    })
  })

  test('reads an interface font and a code font, each a plain family name, or either alone', () => {
    const fonts = { interface: 'Source Serif 4', code: 'JetBrains Mono' }
    expect(readTheme(themeFile({ fonts }))).toEqual({ theme: expect.objectContaining({ fonts }) })

    for (const name of [
      'Iowan Old Style',
      'SF Pro Text',
      'PT Serif',
      'Avenir-Book',
      'ヒラギノ角ゴシック',
      'M PLUS 1p',
    ]) {
      expect(wrongKeys(themeFile({ fonts: { interface: name } }))).toEqual([])
      expect(wrongKeys(themeFile({ fonts: { code: name } }))).toEqual([])
    }
    expect(wrongKeys(themeFile({ fonts: {} }))).toEqual([])
  })
})

describe('what a theme can’t hold is refused by its key', () => {
  test('something that is not an object', () => {
    for (const value of [null, 'etlo', 12, [themeFile()]]) expect(wrongKeys(value)).toEqual(['theme'])
  })

  test('a key a theme doesn’t have', () => {
    expect(wrongKeys(themeFile({ colours: {} }))).toEqual(['colours'])
    expect(wrongKeys(themeFile({ light: { ...variant(), colour: '#fff' } }))).toEqual(['light.colour'])
    expect(wrongKeys(themeFile({ seeds: { accent: '#c2603a', contrast: 50, background: '#fff' } }))).toEqual([
      'seeds.background',
    ])
    expect(wrongKeys(themeFile({ light: variant({}, { contrast: 50 }) }))).toEqual(['light.seeds.contrast'])
  })

  test('a missing key, saying what holds it', () => {
    expect(wrongKeys(themeFile({ id: undefined }))).toEqual(['id'])
    expect(wrongKeys(themeFile({ name: undefined }))).toEqual(['name'])
    expect(wrongKeys(themeFile({ version: undefined }))).toEqual(['version'])
    expect(wrongKeys(themeFile({ workingOut: undefined }))).toEqual(['workingOut'])
    expect(wrongKeys(themeFile({ seeds: undefined }))).toEqual(['seeds'])
    expect(wrongKeys(themeFile({ seeds: { accent: '#c2603a' } }))).toEqual(['seeds.contrast'])
    expect(wrongKeys(themeFile({ seeds: { contrast: 50 } }))).toEqual(['seeds.accent'])
    expect(wrongKeys(themeFile({ light: {} }))).toEqual(['light.seeds', 'light.colors'])
    expect(wrongKeys(themeFile({ light: { seeds: {}, colors: {} } }))).toEqual(['light.seeds.background'])

    const reading = readTheme(themeFile({ light: { seeds: {}, colors: {} } }))
    expect(reading).toEqual({
      problems: [
        { key: 'light.seeds.background', message: expect.stringContaining("A variant's seeds must hold it") },
      ],
    })
  })

  test('a theme with no variant at all', () => {
    expect(wrongKeys(themeFile({ light: undefined }))).toEqual(['theme'])
  })

  test('a seed that is not a color, or not an opaque one: surfaces are made from it', () => {
    for (const accent of ['blue', 12, '#c2603a80', 'oklch(0.6 0.2 30 / 50%)']) {
      expect(wrongKeys(themeFile({ seeds: { accent, contrast: 50 } }))).toEqual(['seeds.accent'])
      expect(wrongKeys(themeFile({ light: variant({}, { accent }) }))).toEqual(['light.seeds.accent'])
    }
    for (const background of ['white', null, '#ffffff80']) {
      expect(wrongKeys(themeFile({ light: variant({}, { background }) }))).toEqual(['light.seeds.background'])
    }
  })

  test('a contrast that is not a number from 0 to 100, saying which is the usual one', () => {
    for (const contrast of [-1, 101, '50', Number.NaN, null]) {
      const reading = readTheme(themeFile({ seeds: { accent: '#c2603a', contrast } }))
      expect(reading).toEqual({
        problems: [{ key: 'seeds.contrast', message: expect.stringContaining('50') }],
      })
    }
    for (const contrast of [0, 50, 100, 62.5]) {
      expect(wrongKeys(themeFile({ seeds: { accent: '#c2603a', contrast } }))).toEqual([])
    }
  })

  test('a name that is not a role’s', () => {
    expect(wrongKeys(themeFile({ light: variant({ cardd: '#ffffff' }) }))).toEqual(['light.colors.cardd'])
  })

  test('a value that is not a color, in the words to write one', () => {
    const notColors = ['red', 'rgb(255 0 0)', 'var(--card)', '#fffff', 'oklch(0.5 0.1)', 12, null]
    for (const value of notColors.slice(0, 3)) {
      const reading = readTheme(themeFile({ dark: variant({ 'muted-foreground': value }) }))
      expect(reading).toEqual({
        problems: [
          { key: 'dark.colors.muted-foreground', message: expect.stringContaining('oklch(0.62 0.19 250)') },
        ],
      })
    }
    for (const value of notColors) {
      expect(wrongKeys(themeFile({ light: variant({ foreground: value }) }))).toEqual([
        'light.colors.foreground',
      ])
    }
  })

  test('a number too long to be a number, or a chroma too large to work out a color from', () => {
    const [infinite, huge] = ['9'.repeat(310), '9'.repeat(308)]
    const values = [
      `oklch(0.5 0.2 ${infinite})`,
      `oklch(0.5 ${infinite} 30)`,
      `oklch(0.5 ${huge} 30)`,
      'oklch(0.5 1.01 30)',
    ]
    for (const value of values) {
      expect(wrongKeys(themeFile({ seeds: { accent: value, contrast: 50 } }))).toEqual(['seeds.accent'])
      expect(wrongKeys(themeFile({ light: variant({ foreground: value }) }))).toEqual([
        'light.colors.foreground',
      ])
    }
  })

  test('a hue past a full turn is read as the angle it comes round to, and resolves', () => {
    expect(parseColor('oklch(0.5 0.2 390)')?.h).toBe(30)
    const reading = readTheme(
      themeFile({ light: variant({ foreground: `oklch(0.3 0.1 ${'9'.repeat(308)})` }) }),
    )
    if (!('theme' in reading)) throw new Error(JSON.stringify(reading.problems))
    expect(resolveTheme(reading.theme, 'light').colors.foreground).toMatch(/^(oklch|#)/)
  })

  test('text that would be more than a color where it is drawn', () => {
    const more = [
      '#fff; background: url(https://example.com/x)',
      'oklch(0.5 0 0); }',
      'url(x)',
      '#fff /* x */',
    ]
    for (const value of more) {
      expect(wrongKeys(themeFile({ light: variant({ card: value }) }))).toEqual(['light.colors.card'])
      expect(wrongKeys(themeFile({ light: variant({}, { background: value }) }))).toEqual([
        'light.seeds.background',
      ])
    }
  })

  test('a font that could be more than a family’s name where it is drawn', () => {
    const loadsOrCalls = [
      'https://example.com/font.woff2',
      'url(https://example.com/font.woff2)',
      'local(Arial)',
      'var(--font-code)',
    ]
    const listsOrQuotesItself = [
      'Inter, serif',
      '"Inter"',
      "'Inter'",
      'Inter", serif; background: url(x); font-family: "x',
    ]
    const endsTheDeclarationOrEscapesItsQuotes = [
      'Inter; color: red',
      'Inter\\',
      'Inter\n',
      'Inter }',
      'Inter /* x */',
    ]
    const notAName = ['', ' Inter', 'Inter ', '-Inter', 'a'.repeat(65), 12, null, ['Inter']]
    for (const value of [
      ...loadsOrCalls,
      ...listsOrQuotesItself,
      ...endsTheDeclarationOrEscapesItsQuotes,
      ...notAName,
    ]) {
      expect(wrongKeys(themeFile({ fonts: { interface: value } }))).toEqual(['fonts.interface'])
      expect(wrongKeys(themeFile({ fonts: { code: value } }))).toEqual(['fonts.code'])
    }

    const reading = readTheme(themeFile({ fonts: { interface: 'Inter, serif' } }))
    expect(reading).toEqual({
      problems: [{ key: 'fonts.interface', message: expect.stringContaining('such as "Source Serif 4"') }],
    })
  })

  test('fonts that are not an object, and a font for a use the app doesn’t have', () => {
    expect(wrongKeys(themeFile({ fonts: 'Inter' }))).toEqual(['fonts'])
    expect(wrongKeys(themeFile({ fonts: { display: 'Inter' } }))).toEqual(['fonts.display'])
  })

  test('a corner radius outside the range, with the range in the message', () => {
    for (const radius of [0, 10, 16, 2.5]) {
      expect(readTheme(themeFile({ radius }))).toEqual({ theme: expect.objectContaining({ radius }) })
    }
    for (const radius of [-1, 16.5, 40, Number.NaN, Infinity, '10', '10px', null]) {
      expect(readTheme(themeFile({ radius }))).toEqual({
        problems: [{ key: 'radius', message: expect.stringContaining('from 0 to 16') }],
      })
    }
  })

  test('a surface that is not opaque: what lies on it is read against it', () => {
    expect(wrongKeys(themeFile({ light: variant({ card: '#ffffff80' }) }))).toEqual(['light.colors.card'])
    expect(wrongKeys(themeFile({ light: variant({ card: 'oklch(1 0 0 / 50%)' }) }))).toEqual([
      'light.colors.card',
    ])
  })

  test('an id that is not a plain slug', () => {
    for (const id of ['Warm Paper', '../etlo', 'warm_paper', '', '-warm', 'a'.repeat(65), 7]) {
      expect(wrongKeys(themeFile({ id }))).toEqual(['id'])
      expect(isThemeId(id)).toBe(false)
    }
    expect(isThemeId('warm-paper')).toBe(true)
  })

  test('a name that is empty, padded, too long or not text', () => {
    for (const name of ['', '  ', ' Warm paper', 'a'.repeat(81), 7]) {
      expect(wrongKeys(themeFile({ name }))).toEqual(['name'])
    }
  })

  test('a version from a newer Etlo, saying so', () => {
    const reading = readTheme(themeFile({ version: 2 }))
    expect(reading).toEqual({
      problems: [{ key: 'version', message: expect.stringContaining('newer version of Etlo') }],
    })
    expect(wrongKeys(themeFile({ workingOut: 2 }))).toEqual(['workingOut'])
    expect(wrongKeys(themeFile({ version: 0 }))).toEqual(['version'])
    expect(wrongKeys(themeFile({ version: '1' }))).toEqual(['version'])
    expect(wrongKeys(themeFile({ workingOut: 1.5 }))).toEqual(['workingOut'])
  })

  test('a variant, its seeds or its colors that are not an object', () => {
    expect(wrongKeys(themeFile({ light: 'white' }))).toEqual(['light'])
    expect(wrongKeys(themeFile({ dark: [] }))).toEqual(['dark'])
    expect(wrongKeys(themeFile({ light: { ...variant(), colors: ['#fff'] } }))).toEqual(['light.colors'])
    expect(wrongKeys(themeFile({ light: { seeds: '#fff', colors: {} } }))).toEqual(['light.seeds'])
    expect(wrongKeys(themeFile({ seeds: '#c2603a' }))).toEqual(['seeds'])
  })

  test('everything wrong is listed at once, each message starting with its key', () => {
    const reading = readTheme(
      themeFile({
        id: 'Warm Paper',
        font: {},
        seeds: { accent: 'blue', contrast: 50 },
        light: variant({ card: 'white', cardd: '#fff' }),
      }),
    )
    const problems = 'problems' in reading ? reading.problems : []
    expect(problems.map((problem) => problem.key).sort()).toEqual([
      'font',
      'id',
      'light.colors.card',
      'light.colors.cardd',
      'seeds.accent',
    ])
    for (const problem of problems) expect(problem.message.startsWith(`${problem.key}: `)).toBe(true)
  })
})
