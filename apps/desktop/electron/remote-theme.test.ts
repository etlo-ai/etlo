import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES } from '@etlo/theme'
import { DEFAULT_CHOICES, type ThemesState } from '../shared/theme-choices'
import { themePaint } from '../shared/theme-paint'
import { remoteLook } from './remote-theme'

function clay(appearance: 'light' | 'dark' | 'system'): ThemesState {
  return {
    themes: [],
    unreadable: [],
    imageStamps: {},
    choices: { appearance, light: 'clay', dark: undefined, themeCss: true },
  }
}

function declarations(css: string) {
  return Object.fromEntries(
    [...css.matchAll(/([a-z-][a-z0-9-]*)\s*:\s*([^;{}]+);/g)].map(([, name, value]) => [name, value!.trim()]),
  )
}

describe('remoteLook', () => {
  test('draws no backdrop: no picture, no glass, only the theme’s opaque colors', () => {
    const clayTheme = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
    const backdrop = { image: 'backdrop-dark.jpg', blur: 16, tint: 65 }
    const gradient = {
      gradient: {
        angle: 90,
        stops: [
          { color: '#14202b', at: 0 },
          { color: '#c2603a', at: 100 },
        ],
      },
      blur: 0,
      tint: 70,
    }
    const photo = {
      ...clayTheme,
      id: 'photo',
      name: 'Photo',
      light: { ...clayTheme.light!, backdrop: gradient },
      dark: { ...clayTheme.dark!, backdrop },
    }
    const state: ThemesState = {
      themes: [photo],
      unreadable: [],
      imageStamps: {},
      choices: { appearance: 'dark', light: 'photo', dark: 'photo', themeCss: true },
    }
    for (const dark of [true, false]) {
      const { css } = remoteLook(state, { dark })
      expect(css).not.toMatch(/glass|gradient|url\(|backdrop|data:/)
      expect(declarations(css)['--sidebar']).toMatch(/^#[0-9a-f]{6} !important$/)
    }
  })

  test('draws the theme in use for the appearance the desktop app draws, over whatever the page set', () => {
    const dark = remoteLook(clay('dark'), { dark: true })
    expect(dark.dark).toBe(true)
    expect(declarations(dark.css)['--sidebar']).toBe('#161310 !important')
    expect(declarations(dark.css)['color-scheme']).toBe('dark !important')

    const light = remoteLook(clay('light'), { dark: false })
    expect(light.dark).toBe(false)
    expect(declarations(light.css)['--sidebar']).toBe('#f3efe9 !important')
    expect(declarations(light.css)['color-scheme']).toBe('light !important')
  })

  test('on System, what the system draws decides', () => {
    expect(declarations(remoteLook(clay('system'), { dark: true }).css)['--sidebar']).toBe(
      '#161310 !important',
    )
    expect(declarations(remoteLook(clay('system'), { dark: false }).css)['--sidebar']).toBe(
      '#f3efe9 !important',
    )
  })

  test('the system’s “increase contrast” raises the targets, as in the app’s own page', () => {
    const clayTheme = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
    const raised = declarations(remoteLook(clay('dark'), { dark: true, moreContrast: true }).css)

    expect(raised['--muted-foreground']).toBe(
      `${themePaint(clayTheme, clayTheme, { moreContrast: true }).dark['--muted-foreground']} !important`,
    )
    expect(raised['--muted-foreground']).not.toBe(
      declarations(remoteLook(clay('dark'), { dark: true }).css)['--muted-foreground'],
    )
  })

  test('a page of the last release before themes has every variable it draws a theme’s parts with set', () => {
    const before = [
      'background',
      'foreground',
      'card',
      'card-foreground',
      'popover',
      'popover-foreground',
      'primary',
      'primary-foreground',
      'secondary',
      'secondary-foreground',
      'muted',
      'muted-foreground',
      'accent',
      'accent-foreground',
      'destructive',
      'destructive-foreground',
      'border',
      'input',
      'input-hover',
      'input-focus',
      'ring',
      'chart-1',
      'chart-2',
      'chart-3',
      'chart-4',
      'chart-5',
      'chart-extra-l',
      'chart-goal',
      'radius',
      'sidebar',
      'sidebar-foreground',
      'sidebar-primary',
      'sidebar-primary-foreground',
      'sidebar-accent',
      'sidebar-accent-foreground',
      'sidebar-border',
      'sidebar-ring',
      'success',
      'success-foreground',
      'info',
      'info-foreground',
      'warning',
      'warning-foreground',
      'invert',
      'invert-foreground',
      'code-keyword',
      'code-string',
      'code-number',
      'code-function',
      'code-comment',
    ]
    const set = declarations(remoteLook(clay('dark'), { dark: true }).css)
    expect(before.filter((name) => set[`--${name}`] === undefined)).toEqual([])
  })

  test('a value that could end the rule is left out, so nothing but variables reaches the page', () => {
    const state: ThemesState = {
      themes: [
        {
          ...BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!,
          id: 'sly',
          fonts: { interface: 'x"; } body { display: none } :root { --a: "' },
        },
      ],
      unreadable: [],
      imageStamps: {},
      choices: { appearance: 'dark', light: 'sly', dark: undefined, themeCss: true },
    }
    const { css } = remoteLook(state, { dark: true })
    expect(css).not.toContain('display')
    expect(css.match(/[{}]/g)).toEqual(['{', '}'])
    expect(declarations(css)['--sidebar']).toBe('#161310 !important')
  })

  test('a theme’s CSS never reaches the page, whether theme CSS is on or not', () => {
    const styled = {
      ...BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!,
      id: 'neon',
      css: '[data-slot="sidebar"] { outline: 3px solid hotpink }',
    }
    for (const themeCss of [true, false]) {
      const state: ThemesState = {
        themes: [styled],
        unreadable: [],
        imageStamps: {},
        choices: { appearance: 'dark', light: 'neon', dark: undefined, themeCss },
      }
      const { css } = remoteLook(state, { dark: true })
      expect(css).not.toMatch(/hotpink|3px solid|data-slot/)
      expect(css.match(/[{}]/g)).toEqual(['{', '}'])
    }
  })

  test('with no theme picked, the page is drawn in the stock look', () => {
    const state: ThemesState = { themes: [], unreadable: [], choices: DEFAULT_CHOICES, imageStamps: {} }
    expect(declarations(remoteLook(state, { dark: true }).css)['--sidebar']).toBe('#0d0f12 !important')
  })
})
