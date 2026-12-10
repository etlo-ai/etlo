import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { BUNDLED_FONTS, STOCK_THEME, cssVariables, resolveTheme } from '@etlo/theme'

const SAME_IN_BOTH = ['--font-interface', '--font-code', '--font-headings', '--radius']

const uncommented = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, '')

const CSS = uncommented(readFileSync(new URL('./app.css', import.meta.url), 'utf8'))
const FONTS_CSS = uncommented(readFileSync(new URL('./fonts/fonts.css', import.meta.url), 'utf8'))

function declared(selector: string) {
  const start = CSS.indexOf(`${selector} {`)
  const block = CSS.slice(start, CSS.indexOf('}', start))
  const variables = [...block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map(([, name, value]) => [name, value])
  return Object.fromEntries(variables)
}

function perAppearance(variables: Record<string, string>) {
  return Object.fromEntries(Object.entries(variables).filter(([name]) => !SAME_IN_BOTH.includes(name)))
}

test('the stylesheet holds the stock theme’s resolved colors, palettes, fonts and radius, light and dark', () => {
  expect(declared(':root')).toEqual(cssVariables(resolveTheme(STOCK_THEME, 'light')))
  expect(declared('.dark')).toEqual(perAppearance(cssVariables(resolveTheme(STOCK_THEME, 'dark'))))
})

test('Tailwind’s font utilities read the variables the theme writes, each under a name of its own', () => {
  const start = CSS.indexOf('@theme inline {')
  const block = CSS.slice(start, CSS.indexOf('}', start))
  const fonts = Object.fromEntries(
    [...block.matchAll(/(--font-[a-z]+):\s*var\((--[a-z-]+)\);/g)].map(
      ([, name = '', value = '']) => [name, value] as const,
    ),
  )
  expect(fonts).toEqual({
    '--font-heading': '--font-headings',
    '--font-sans': '--font-interface',
    '--font-mono': '--font-code',
  })
  const written = Object.keys(cssVariables(resolveTheme(STOCK_THEME, 'light')))
  for (const variable of Object.values(fonts)) expect(written).toContain(variable)
})

const FACES = [...FONTS_CSS.matchAll(/@font-face\s*{([^}]*)}/g)].map(([, rule = '']) => ({
  family: /font-family:\s*"([^"]+)"/.exec(rule)?.[1],
  sources: [...rule.matchAll(/url\(([^)]*)\)/g)].map(([, source = '']) => source),
}))

test('every bundled font is a file in the app with its license beside it, and nothing is fetched', () => {
  for (const font of BUNDLED_FONTS.filter((font) => font.name !== 'Geist')) {
    const faces = FACES.filter((face) => face.family === font.family)
    expect(faces.length, font.name).toBeGreaterThan(0)
    for (const source of faces.flatMap((face) => face.sources)) {
      expect(source, font.name).toMatch(/^"\.\/[a-z0-9-]+\/[a-z0-9-]+\.woff2"$/)
      const file = new URL(source.slice(1, -1), new URL('./fonts/', import.meta.url))
      expect(existsSync(file), source).toBe(true)
      expect(readFileSync(new URL('./OFL.txt', file), 'utf8')).toContain('SIL Open Font License, Version 1.1')
    }
  }
  const families = new Set(BUNDLED_FONTS.map((font) => font.family))
  expect(FACES.filter((face) => !families.has(face.family ?? ''))).toEqual([])
})

test('content-visibility isolation leaves room for card rings and reveals all blocks when printing', () => {
  expect(CSS).toMatch(/\[data-content-visibility="auto"\]\s*\{[^}]*overflow-clip-margin:\s*4px;/)
  expect(CSS).toMatch(
    /@media print\s*\{\s*\[data-content-visibility="auto"\]\s*\{\s*content-visibility:\s*visible !important;/,
  )
})

test('UI SDK layer.css is imported on line 1 of app.css', () => {
  const firstLine = readFileSync(new URL('./app.css', import.meta.url), 'utf8').split('\n')[0]
  expect(firstLine).toBe('@import "@ui-sdk/core/layer.css";')
})
