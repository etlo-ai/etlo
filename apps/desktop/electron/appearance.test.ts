import { afterEach, beforeEach, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { BUILT_IN_THEMES, resolveTheme, type Theme } from '@etlo/theme'
import { DEFAULT_CHOICES, type ThemeChoices } from '../shared/theme-choices'
import {
  appWindowAppearance,
  paintAppWindows,
  readOldChoices,
  removeOldChoices,
  themeMenu,
  windowBackground,
} from './appearance'

let folder: string

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'appearance-'))
})

afterEach(() => {
  rmSync(folder, { recursive: true, force: true })
})

test('no old file means no old choices', () => {
  expect(readOldChoices(folder)).toBeUndefined()
})

test('the main process’s mirror is read, and an appearance mirrored before themes reads with no theme', () => {
  writeFileSync(join(folder, 'appearance.json'), JSON.stringify({ appearance: 'light', light: 'clay' }))
  expect(readOldChoices(folder)).toEqual({
    appearance: 'light',
    light: 'clay',
    dark: undefined,
    themeCss: true,
  })

  writeFileSync(join(folder, 'appearance.json'), JSON.stringify({ appearance: 'dark' }))
  expect(readOldChoices(folder)).toEqual({ ...DEFAULT_CHOICES, appearance: 'dark' })
})

test('the mirror from when the appearance was called the theme is read, and the later one wins', () => {
  writeFileSync(join(folder, 'theme.json'), JSON.stringify({ theme: 'dark' }))
  expect(readOldChoices(folder)).toEqual({ ...DEFAULT_CHOICES, appearance: 'dark' })

  writeFileSync(join(folder, 'appearance.json'), JSON.stringify({ appearance: 'light' }))
  expect(readOldChoices(folder)).toEqual({ ...DEFAULT_CHOICES, appearance: 'light' })
})

test('a damaged file, or a value it does not know, means the default for that choice', () => {
  writeFileSync(join(folder, 'theme.json'), 'nope')
  expect(readOldChoices(folder)).toEqual(DEFAULT_CHOICES)
  writeFileSync(join(folder, 'appearance.json'), JSON.stringify({ appearance: 'sepia', light: '../x' }))
  expect(readOldChoices(folder)).toEqual(DEFAULT_CHOICES)
})

test('the old files go, and nothing else', () => {
  writeFileSync(join(folder, 'theme.json'), '{}')
  writeFileSync(join(folder, 'appearance.json'), '{}')
  writeFileSync(join(folder, 'connections.json'), '{}')

  removeOldChoices(folder)
  removeOldChoices(folder)

  expect(readdirSync(folder)).toEqual(['connections.json'])
})

test('a window opens in the default theme’s frame color until a theme is picked', () => {
  expect(windowBackground(DEFAULT_CHOICES, BUILT_IN_THEMES, false)).toBe('#fbfbfb')
  expect(windowBackground(DEFAULT_CHOICES, BUILT_IN_THEMES, true)).toBe('#0e0f15')
})

test('a window opens in the picked theme’s frame color, for the appearance being drawn', () => {
  const clay = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
  const frame = (dark: boolean) => resolveTheme(clay, dark ? 'dark' : 'light').colors.sidebar

  const picked: ThemeChoices = { appearance: 'system', light: 'clay', dark: undefined, themeCss: true }
  expect(windowBackground(picked, BUILT_IN_THEMES, false)).toBe(frame(false))
  expect(windowBackground(picked, BUILT_IN_THEMES, true)).toBe(frame(true))
  expect(frame(false)).not.toBe(frame(true))

  const lightOnly: ThemeChoices = { appearance: 'system', light: 'clay', dark: 'etlo', themeCss: true }
  expect(windowBackground(lightOnly, BUILT_IN_THEMES, false)).toBe(frame(false))
  expect(windowBackground(lightOnly, BUILT_IN_THEMES, true)).toBe('#0e0f15')
})

test('a window opens in the frame color of a theme of the person’s own', () => {
  const ink: Theme = {
    version: 1,
    workingOut: 1,
    id: 'ink',
    name: 'Ink',
    seeds: { accent: '#3b82f6', contrast: 50 },
    dark: { seeds: { background: '#0b1020' }, colors: { sidebar: '#101830' } },
  }

  const choices: ThemeChoices = { appearance: 'dark', light: undefined, dark: 'ink', themeCss: true }
  expect(windowBackground(choices, [...BUILT_IN_THEMES, ink], true)).toBe('#101830')
})

test('a picked theme the app doesn’t have opens the window in the stock look', () => {
  const gone: ThemeChoices = { appearance: 'dark', light: 'gone', dark: 'gone', themeCss: true }
  expect(windowBackground(gone, BUILT_IN_THEMES, true)).toBe('#0e0f15')
})

test('the native menu turns theme CSS off, and on again, leaving the theme picked', () => {
  const styled: ThemeChoices = { appearance: 'dark', light: 'neon', dark: 'neon', themeCss: true }
  const [off] = themeMenu(styled)
  expect(off).toEqual({ label: 'Turn Off Theme CSS', choices: { ...styled, themeCss: false } })
  const [on] = themeMenu(off!.choices)
  expect(on).toEqual({ label: 'Turn On Theme CSS', choices: styled })
})

test('the native menu puts the stock look in both appearances, the appearance and the switch kept', () => {
  const styled: ThemeChoices = { appearance: 'dark', light: 'neon', dark: 'paper', themeCss: true }
  expect(themeMenu(styled)[1]).toEqual({
    label: 'Use the Stock Look',
    choices: { appearance: 'dark', light: undefined, dark: undefined, themeCss: true },
  })
})

test('a theme paints the app’s windows and the remote engines shown in them, never a website’s sign-in window', () => {
  const painted = new Map<string, string>()
  const window = (name: string) => ({ setBackgroundColor: (color: string) => painted.set(name, color) })
  const [app, second, signIn] = [window('app'), window('second'), window('sign-in')]
  let repainted = false
  const remotes = {
    setBackground: (color: string) => painted.set('remote', color),
    repaint: () => (repainted = true),
  }
  signIn.setBackgroundColor('#ffffff')

  paintAppWindows('#2b2825', new Set([app, second]), remotes)

  expect(Object.fromEntries(painted)).toEqual({
    'sign-in': '#ffffff',
    app: '#2b2825',
    second: '#2b2825',
    remote: '#2b2825',
  })
  expect(repainted).toBe(true)

  paintAppWindows('#f6f8fa', new Set([app]), remotes, '#00000000')
  expect(painted.get('app')).toBe('#00000000')
  expect(painted.get('remote')).toBe('#f6f8fa')
})

test('macOS app windows use transparent sidebar vibrancy while other platforms stay opaque', () => {
  expect(appWindowAppearance('#f6f8fa', 'darwin')).toEqual({
    backgroundColor: '#00000000',
    vibrancy: 'sidebar',
    visualEffectState: 'followWindow',
  })
  expect(appWindowAppearance('#f6f8fa', 'win32')).toEqual({ backgroundColor: '#f6f8fa' })
})
