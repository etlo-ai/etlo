import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { STOCK_THEME, cssVariables, resolveTheme, windowColor, type Theme } from '@etlo/theme'
import { drawsDark, readAppearance, saveAppearance, type AppearanceStorage } from '~shared/appearance'
import { keepPaint, themePaint } from './theme'

function pageStorage(entries: Record<string, string> = {}) {
  const kept = new Map(Object.entries(entries))
  const storage: AppearanceStorage = {
    read: (key) => kept.get(key) ?? null,
    write: (key, value) => {
      if (value === null) kept.delete(key)
      else kept.set(key, value)
    },
  }
  return { storage, entries: () => Object.fromEntries(kept) }
}

test('a choice saved under the old key is carried over to the new one, once', () => {
  const page = pageStorage({ 'etlo:theme': 'dark' })

  expect(readAppearance(page.storage)).toBe('dark')
  expect(page.entries()).toEqual({ 'etlo:appearance': 'dark' })
  expect(readAppearance(page.storage)).toBe('dark')
})

test('a choice of System made after the carry-over is not undone by the old key', () => {
  const page = pageStorage({ 'etlo:theme': 'dark' })
  readAppearance(page.storage)

  saveAppearance(page.storage, 'system')

  expect(readAppearance(page.storage)).toBe('system')
  expect(page.entries()).toEqual({ 'etlo:appearance': 'system' })
})

test('choosing the default Dark appearance leaves no key behind', () => {
  const page = pageStorage({ 'etlo:appearance': 'light' })

  saveAppearance(page.storage, 'dark')

  expect(readAppearance(page.storage)).toBe('dark')
  expect(page.entries()).toEqual({})
})

test('a saved choice is read back', () => {
  const page = pageStorage()
  saveAppearance(page.storage, 'light')
  expect(readAppearance(page.storage)).toBe('light')
})

interface FirstPaint {
  name: string
  stored: Record<string, string>
  systemDark: boolean
  dark: boolean
}

const FIRST_PAINTS: FirstPaint[] = [
  { name: 'nothing saved, light system defaults to Dark', stored: {}, systemDark: false, dark: true },
  { name: 'nothing saved, dark system defaults to Dark', stored: {}, systemDark: true, dark: true },
  {
    name: 'System on a light system',
    stored: { 'etlo:appearance': 'system' },
    systemDark: false,
    dark: false,
  },
  { name: 'System on a dark system', stored: { 'etlo:appearance': 'system' }, systemDark: true, dark: true },
  { name: 'Dark on a light system', stored: { 'etlo:appearance': 'dark' }, systemDark: false, dark: true },
  { name: 'Light on a dark system', stored: { 'etlo:appearance': 'light' }, systemDark: true, dark: false },
  { name: 'Dark under the old key', stored: { 'etlo:theme': 'dark' }, systemDark: false, dark: true },
  { name: 'Light under the old key', stored: { 'etlo:theme': 'light' }, systemDark: true, dark: false },
  {
    name: 'the new key wins over the old',
    stored: { 'etlo:appearance': 'light', 'etlo:theme': 'dark' },
    systemDark: true,
    dark: false,
  },
  {
    name: 'an unknown value defaults to Dark',
    stored: { 'etlo:appearance': 'sepia' },
    systemDark: false,
    dark: true,
  },
  {
    name: 'an unknown old value defaults to Dark',
    stored: { 'etlo:theme': 'sepia' },
    systemDark: false,
    dark: true,
  },
  {
    name: 'an unknown value is not replaced by the old key',
    stored: { 'etlo:appearance': 'sepia', 'etlo:theme': 'light' },
    systemDark: false,
    dark: true,
  },
]

const BOOT_SCRIPT = readFileSync(new URL('../../public/appearance-init.js', import.meta.url), 'utf8')

function bootScript({ stored, systemDark }: Pick<FirstPaint, 'stored' | 'systemDark'>, storageFails = false) {
  let dark: boolean | undefined
  const colors: Record<string, string> = {}
  const localStorage = {
    getItem(key: string) {
      if (storageFails) throw new Error('storage is unavailable')
      return stored[key] ?? null
    },
  }
  const window = { matchMedia: (query: string) => ({ matches: query.includes('dark') && systemDark }) }
  const toggle = (name: string, force: boolean) => {
    if (name === 'dark') dark = force
  }
  const setProperty = (name: string, value: string) => {
    colors[name] = value
  }
  const document = { documentElement: { classList: { toggle }, style: { setProperty } } }
  runInNewContext(BOOT_SCRIPT, { localStorage, window, document })
  return { dark, colors }
}

describe('the first paint', () => {
  for (const paint of FIRST_PAINTS) {
    test(`${paint.name}: the module and the boot script agree`, () => {
      const module = drawsDark(readAppearance(pageStorage(paint.stored).storage), paint.systemDark)
      expect({ module, bootScript: bootScript(paint).dark }).toEqual({
        module: paint.dark,
        bootScript: paint.dark,
      })
    })
  }

  test('the boot script defaults to Dark when storage is unavailable', () => {
    expect(bootScript({ stored: {}, systemDark: false }, true)).toEqual({ dark: true, colors: {} })
  })
})

const WARM: Theme = {
  ...STOCK_THEME,
  id: 'warm',
  light: { seeds: { background: '#fbf3e6' }, colors: { card: '#fff8f0', foreground: '#3a2a1a' } },
  dark: { seeds: { background: '#18120c' }, colors: { card: '#201810', foreground: '#f0e0d0' } },
}

function keptCopy(light: Theme, dark: Theme, moreContrast = false) {
  const page = pageStorage()
  keepPaint(page.storage, themePaint(light, dark, { moreContrast }))
  return page.entries()
}

describe('the first paint’s colors', () => {
  test('the boot script sets what the resolver gave the light theme on a light page', () => {
    const stored = { ...keptCopy(WARM, STOCK_THEME), 'etlo:appearance': 'light' }
    const boot = bootScript({ stored, systemDark: false })

    expect(boot).toEqual({ dark: false, colors: cssVariables(resolveTheme(WARM, 'light')) })
    expect(boot.colors['--card']).toBe('#fff8f0')
  })

  test('the boot script sets what the resolver gave the dark theme on a dark page', () => {
    const stored = { ...keptCopy(STOCK_THEME, WARM), 'etlo:appearance': 'dark' }

    const boot = bootScript({ stored, systemDark: false })

    expect(boot).toEqual({ dark: true, colors: cssVariables(resolveTheme(WARM, 'dark')) })
    expect(boot.colors['--card']).toBe('#201810')
  })

  test('with "increase contrast" on, the copy is what the resolver gave with more contrast', () => {
    const stored = { ...keptCopy(STOCK_THEME, STOCK_THEME, true), 'etlo:appearance': 'light' }
    const boot = bootScript({ stored, systemDark: false })

    expect(boot.colors).toEqual(cssVariables(resolveTheme(STOCK_THEME, 'light', { moreContrast: true })))
    expect(boot.colors['--muted-foreground']).not.toBe(
      resolveTheme(STOCK_THEME, 'light').colors['muted-foreground'],
    )
  })

  test('the copy of the stock theme is the stylesheet’s own colors', () => {
    const boot = bootScript({ stored: keptCopy(STOCK_THEME, STOCK_THEME), systemDark: true })

    expect(boot.colors).toEqual(cssVariables(resolveTheme(STOCK_THEME, 'dark')))
  })

  test('with no copy kept yet the boot script sets no color, and the stylesheet draws the stock look', () => {
    expect(bootScript({ stored: {}, systemDark: true })).toEqual({ dark: true, colors: {} })
  })

  test('a copy the boot script can’t read sets no color and still sets the appearance', () => {
    for (const copy of ['{', 'null', '"etlo"', '{"dark":"#000"}', '{"light":{"--card":"#fff"}}']) {
      const stored = { 'etlo:theme-paint': copy, 'etlo:appearance': 'dark' }
      expect(bootScript({ stored, systemDark: false })).toEqual({ dark: true, colors: {} })
    }
  })

  test('the loading screen is drawn in the frame’s color, which is the window’s, stock until a copy is kept', () => {
    const page = readFileSync(new URL('../../index.html', import.meta.url), 'utf8')
    const frames = [...page.matchAll(/background: var\(--sidebar, (#[0-9a-f]{6})\);/g)].map(
      (match) => match[1],
    )

    expect(frames).toEqual([
      windowColor(resolveTheme(STOCK_THEME, 'light')),
      windowColor(resolveTheme(STOCK_THEME, 'dark')),
    ])
    expect(frames).toEqual(['#fbfbfb', '#0e0f15'])
  })

  test('the boot script sets only CSS variables, and only to text', () => {
    const copy = { light: {}, dark: { '--card': '#201810', color: 'red', '--radius': 4, cssText: 'x' } }
    const stored = { 'etlo:theme-paint': JSON.stringify(copy) }

    expect(bootScript({ stored, systemDark: true }).colors).toEqual({ '--card': '#201810' })
  })
})
