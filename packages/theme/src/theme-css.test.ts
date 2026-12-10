import { describe, expect, test } from 'bun:test'
import {
  COLOR_ROLES,
  PUBLISHED_SLOTS,
  SLOT_DRAWS,
  THEME_CSS_LIMIT,
  readTheme,
  themeCssProblems,
  themeCssReference,
} from './index'

const LOADS: { probe: string; css: string; names: string }[] = [
  { probe: 'an import by URL', css: '@import url(https://example.com/a.css);', names: '@import' },
  { probe: 'an import by a string', css: '@import "https://example.com/a.css";', names: '@import' },
  { probe: 'an import of inline data', css: '@import url("data:text/css,a{}");', names: '@import' },
  { probe: 'an import in capitals', css: '@IMPORT "a.css";', names: '@import' },
  {
    probe: 'a URL to another host',
    css: 'a { background: url(https://example.com/a.png) }',
    names: 'url(https://example.com/a.png)',
  },
  {
    probe: 'a quoted URL to another host',
    css: 'a { background-image: url("https://example.com/a.png") }',
    names: 'url("https://example.com/a.png")',
  },
  { probe: 'a URL on the page’s own host', css: 'a { background: url(/logo.png) }', names: 'url(/logo.png)' },
  {
    probe: 'a URL relative to the page',
    css: "a { cursor: url('hand.cur'), auto }",
    names: "url('hand.cur')",
  },
  {
    probe: 'a URL to a file',
    css: 'a { background: url(file:///etc/passwd) }',
    names: 'url(file:///etc/passwd)',
  },
  {
    probe: 'a URL in capitals',
    css: 'a { background: URL(https://x.test/a.png) }',
    names: 'url(https://x.test',
  },
  {
    probe: 'a URL with space before it',
    css: 'a { background: url(   "https://x.test/a.png" ) }',
    names: 'url(   "https://x.test/a.png"',
  },
  {
    probe: 'a font from another host',
    css: '@font-face { font-family: X; src: url(https://x.test/x.woff2) }',
    names: 'url(https://x.test/x.woff2)',
  },
  { probe: 'a mask', css: 'a { mask-image: url(https://x.test/m.svg) }', names: 'url(https://x.test/m.svg)' },
  {
    probe: 'an SVG filter by URL',
    css: 'a { filter: url(https://x.test/f.svg#f) }',
    names: 'url(https://x.test',
  },
  {
    probe: 'a custom property holding a URL',
    css: ':root { --picture: url(https://x.test/a.png) }',
    names: 'url(https://x.test/a.png)',
  },
  {
    probe: 'src(), which fetches as url() does',
    css: 'a { background: src("https://x.test/a.png") }',
    names: 'src(',
  },
  { probe: 'image-set() with strings', css: 'a { background: image-set("a.png" 1x) }', names: 'image-set(' },
  {
    probe: 'the prefixed image-set()',
    css: 'a { background: -webkit-image-set("a.png" 1x) }',
    names: '-webkit-image-set(',
  },
  { probe: 'image()', css: 'a { background: image("a.png") }', names: 'image(' },
  { probe: 'a hex escape hiding url', css: 'a { background: \\75 rl(https://x.test/a.png) }', names: 'url(' },
  {
    probe: 'a short hex escape hiding url',
    css: 'a { background: u\\72l(https://x.test/a.png) }',
    names: 'url(',
  },
  { probe: 'a six-digit escape', css: 'a { background: \\000075rl(https://x.test/a.png) }', names: 'url(' },
  { probe: 'an escape hiding @import', css: '@\\69mport "a.css";', names: '@import' },
  { probe: 'a plain-letter escape hiding @import', css: '@im\\port "a.css";', names: '@import' },
  {
    probe: 'an escape hiding image-set',
    css: 'a { background: \\69mage-set("a.png" 1x) }',
    names: 'image-set(',
  },
  {
    probe: 'an escape hiding that a URL isn’t data',
    css: 'a { background: url(d\\61 ta2:x) }',
    names: 'url(data2:x)',
  },
  {
    probe: 'a URL a string makes look like a comment',
    css: 'a { content: "/*"; background: url(https://x.test/a.png); content: "*/" }',
    names: 'url(https://x.test/a.png)',
  },
  {
    probe: 'a URL behind escaped comment marks',
    css: 'a { x: \\2f\\2a; background: url(https://x.test/a.png); y: \\2a\\2f }',
    names: 'url(https://x.test/a.png)',
  },
]

const QUIET: { probe: string; css: string }[] = [
  { probe: 'colors from the color roles', css: '[data-slot="sidebar"] { background: var(--sidebar); }' },
  { probe: 'an inline picture', css: 'a { background: url(data:image/png;base64,iVBORw0KGgo=) }' },
  {
    probe: 'a quoted inline picture',
    css: "a { background: url('data:image/svg+xml,%3Csvg%3E%3C/svg%3E') }",
  },
  {
    probe: 'an inline font',
    css: '@font-face { font-family: X; src: url(data:font/woff2;base64,d09GMg==) }',
  },
  { probe: 'a font on the machine', css: '@font-face { font-family: X; src: local("Helvetica Neue") }' },
  { probe: 'a gradient', css: 'a { background: linear-gradient(90deg, var(--primary), transparent) }' },
  { probe: 'a word that holds url', css: '.curl-box { --curly: 1 } a { content: "curl" }' },
  { probe: 'a background-image property', css: 'a { background-image: none; border-image: none }' },
  { probe: 'an escaped quote in content', css: 'a::before { content: "\\201C" }' },
  {
    probe: 'media and keyframes',
    css: '@media (min-width: 40rem) { a { color: red } } @keyframes x { to { opacity: 0 } }',
  },
]

describe('theme CSS that could load', () => {
  for (const { probe, css, names } of LOADS) {
    test(`is refused: ${probe}`, () => {
      const problems = themeCssProblems(css)
      expect(problems.length).toBeGreaterThan(0)
      expect(problems.join(' ').toLowerCase()).toContain(names.toLowerCase())
    })
  }

  test('names every part that loads, each once', () => {
    const problems = themeCssProblems(
      '@import "a.css"; a { background: url(/a.png) } b { background: url(/b.png) }',
    )
    expect(problems).toHaveLength(3)
  })

  test('says what to do', () => {
    expect(themeCssProblems('a { background: url(/a.png) }')[0]).toContain('data:')
  })
})

describe('theme CSS that loads nothing', () => {
  for (const { probe, css } of QUIET) {
    test(`reads: ${probe}`, () => expect(themeCssProblems(css)).toEqual([]))
  }
})

describe('the size of theme CSS', () => {
  test('is held to the limit, counted in UTF-8 bytes, and the message says the limit', () => {
    const atLimit = `a{}${' '.repeat(THEME_CSS_LIMIT - 3)}`
    expect(themeCssProblems(atLimit)).toEqual([])
    const [problem] = themeCssProblems(`${atLimit}é`)
    expect(problem).toContain(`${THEME_CSS_LIMIT / 1024} KB`)
  })
})

describe('a theme that carries CSS', () => {
  const theme = {
    version: 1,
    workingOut: 1,
    id: 'neon',
    name: 'Neon',
    seeds: { accent: '#c2603a', contrast: 50 },
    light: { seeds: { background: '#fbf7f1' }, colors: {} },
  }

  test('reads, the CSS kept as written', () => {
    const css = '[data-slot="sidebar"] { border-right: 2px solid var(--primary) }'
    expect(readTheme({ ...theme, css })).toEqual({ theme: { ...theme, css } })
  })

  test('is refused under the key css when the CSS could load, naming what loads', () => {
    const reading = readTheme({ ...theme, css: 'a { background: url(https://x.test/a.png) }' })
    expect(reading).toEqual({ problems: [expect.objectContaining({ key: 'css' })] })
    const [problem] = 'problems' in reading ? reading.problems : []
    expect(problem!.message).toStartWith('css: ')
    expect(problem!.message).toContain('url(https://x.test/a.png)')
  })

  test('is refused when the CSS is not text', () => {
    expect(readTheme({ ...theme, css: 12 })).toEqual({ problems: [expect.objectContaining({ key: 'css' })] })
  })
})

describe('the reference of the names theme CSS may rely on', () => {
  const reference = themeCssReference()

  test('lists every published slot, with what it draws where a line says it', () => {
    for (const name of PUBLISHED_SLOTS) expect(reference).toContain(`[data-slot="${name}"]`)
    expect(reference).toContain(`[data-slot="chart-grid"]: ${SLOT_DRAWS['chart-grid']}`)
  })

  test('lists every color role’s variable', () => {
    for (const role of COLOR_ROLES) expect(reference).toContain(`var(--${role.name})`)
  })

  test('says that nothing else is promised, that it loads nothing, and the size limit', () => {
    expect(reference).toContain('Nothing else is promised')
    expect(reference).toContain('loads nothing')
    expect(reference).toContain(`${THEME_CSS_LIMIT / 1024} KB`)
  })
})
