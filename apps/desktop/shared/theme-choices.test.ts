import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, STOCK_THEME, type Theme } from '@etlo/theme'
import type { AppearanceStorage } from './appearance'
import {
  DEFAULT_CHOICES,
  drawnThemes,
  offeredThemes,
  previewedThemes,
  readThemeChoices,
  saveThemeChoices,
  themeChoicesFrom,
  themeDisplayName,
  themeOptions,
  themesOf,
  unreadableInUse,
  type ThemeChoices,
  type ThemesState,
} from './theme-choices'

const BOTH: Theme = { ...STOCK_THEME, id: 'both', name: 'Both' }
const LIGHT_ONLY: Theme = { ...STOCK_THEME, id: 'paper', name: 'Paper', dark: undefined }
const DARK_ONLY: Theme = { ...STOCK_THEME, id: 'midnight', name: 'Midnight', light: undefined }
const THEMES = [STOCK_THEME, BOTH, LIGHT_ONLY, DARK_ONLY]

function choices(changes: Partial<ThemeChoices> = {}): ThemeChoices {
  return { ...DEFAULT_CHOICES, ...changes }
}

function drawn(chosen: ThemeChoices) {
  const { light, dark } = drawnThemes(chosen, THEMES)
  return { light: light.id, dark: dark.id }
}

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

describe('which themes are offered', () => {
  test('a theme with one variant is offered only for that appearance', () => {
    expect(offeredThemes(THEMES, 'light').map((theme) => theme.id)).toEqual(['etlo', 'both', 'paper'])
    expect(offeredThemes(THEMES, 'dark').map((theme) => theme.id)).toEqual(['etlo', 'both', 'midnight'])
  })

  test('every built-in theme is offered for each appearance it has, and Midnight for dark only', () => {
    for (const appearance of ['light', 'dark'] as const) {
      const ids = offeredThemes(BUILT_IN_THEMES, appearance).map((theme) => theme.id)
      expect(ids).toEqual(BUILT_IN_THEMES.filter((theme) => theme[appearance]).map((theme) => theme.id))
    }
    expect(offeredThemes(BUILT_IN_THEMES, 'light').map((theme) => theme.id)).not.toContain('midnight')
    expect(offeredThemes(BUILT_IN_THEMES, 'dark').map((theme) => theme.id)).toContain('midnight')
  })
})

describe('which themes are drawn', () => {
  test('the stock look is labeled Etlo in light and Obsidian & Iris in dark', () => {
    expect(themeDisplayName(STOCK_THEME, 'light')).toBe('Etlo')
    expect(themeDisplayName(STOCK_THEME, 'dark')).toBe('Obsidian & Iris')
    expect(themeDisplayName(BOTH, 'dark')).toBe('Both')
  })

  test('the stock look in both appearances when no theme is picked', () => {
    expect(drawn(choices())).toEqual({ light: 'etlo', dark: 'etlo' })
  })

  test('the light and the dark theme are the same until the other one is picked too', () => {
    expect(drawn(choices({ light: 'both' }))).toEqual({ light: 'both', dark: 'both' })
    expect(drawn(choices({ dark: 'both' }))).toEqual({ light: 'both', dark: 'both' })

    expect(drawn(choices({ light: 'both', dark: 'etlo' }))).toEqual({ light: 'both', dark: 'etlo' })
    expect(drawn(choices({ light: 'paper', dark: 'midnight' }))).toEqual({ light: 'paper', dark: 'midnight' })
  })

  test('a theme with one variant is not drawn in the appearance it has no colors for', () => {
    expect(drawn(choices({ light: 'paper' }))).toEqual({ light: 'paper', dark: 'etlo' })
    expect(drawn(choices({ dark: 'midnight' }))).toEqual({ light: 'etlo', dark: 'midnight' })
  })

  test('a picked theme that is gone, or has no such variant, is drawn in the stock look', () => {
    expect(drawn(choices({ light: 'deleted', dark: 'both' }))).toEqual({ light: 'etlo', dark: 'both' })
    expect(drawn(choices({ light: 'midnight', dark: 'paper' }))).toEqual({ light: 'etlo', dark: 'etlo' })
    expect(drawn(choices({ light: 'deleted' }))).toEqual({ light: 'etlo', dark: 'etlo' })
  })
})

describe('what is drawn while a theme is previewed', () => {
  const draft: Theme = { ...LIGHT_ONLY, id: 'draft', name: 'Draft' }

  test('the previewed theme takes the place of the drawn one where it has a variant', () => {
    const drawn = drawnThemes(choices({ light: 'both' }), THEMES)
    const previewed = previewedThemes(drawn, { theme: draft, appearance: undefined })

    expect(previewed.light).toBe(draft)
    expect(previewed.dark.id).toBe('both')
  })

  test('nothing previewed is what is drawn', () => {
    const drawn = drawnThemes(choices({ light: 'both' }), THEMES)

    expect(previewedThemes(drawn, undefined)).toBe(drawn)
  })
})

describe('what a picker lists', () => {
  test('the themes offered for its appearance, the one drawn marked', () => {
    const options = themeOptions(choices({ light: 'both' }), THEMES, 'dark')

    expect(options.map((option) => [option.theme.id, option.chosen])).toEqual([
      ['etlo', false],
      ['both', true],
      ['midnight', false],
    ])
  })

  test('the stock look is marked when the picked theme can’t be drawn', () => {
    const options = themeOptions(choices({ light: 'deleted' }), THEMES, 'light')

    expect(options.filter((option) => option.chosen).map((option) => option.theme.id)).toEqual(['etlo'])
  })
})

describe('where the choices are kept', () => {
  test('nothing saved is Dark and no theme picked', () => {
    expect(readThemeChoices(pageStorage().storage)).toEqual({
      appearance: 'dark',
      light: undefined,
      dark: undefined,
      themeCss: true,
    })
  })

  test('saved choices are read back', () => {
    const page = pageStorage()
    const saved: ThemeChoices = { appearance: 'system', light: 'clay', dark: 'etlo', themeCss: false }

    saveThemeChoices(page.storage, saved)

    expect(readThemeChoices(page.storage)).toEqual(saved)
    expect(page.entries()).toEqual({
      'etlo:appearance': 'system',
      'etlo:light-theme': 'clay',
      'etlo:dark-theme': 'etlo',
      'etlo:theme-css': 'off',
    })
  })

  test('a choice taken back leaves no key behind', () => {
    const page = pageStorage()
    saveThemeChoices(page.storage, { appearance: 'light', light: 'clay', dark: 'clay', themeCss: false })

    saveThemeChoices(page.storage, DEFAULT_CHOICES)

    expect(page.entries()).toEqual({})
  })

  test('an appearance saved before themes is kept, with no theme picked', () => {
    const page = pageStorage({ 'etlo:theme': 'dark' })

    expect(readThemeChoices(page.storage)).toEqual({ ...DEFAULT_CHOICES, appearance: 'dark' })
  })
})

describe('choices that arrive from outside: a file, another process', () => {
  test('are read as they were written', () => {
    const sent: ThemeChoices = { appearance: 'light', light: 'clay', dark: undefined, themeCss: false }

    expect(themeChoicesFrom(JSON.parse(JSON.stringify(sent)))).toEqual(sent)
  })

  test('anything unreadable in them is the default for that choice', () => {
    expect(themeChoicesFrom(null)).toEqual(DEFAULT_CHOICES)
    expect(themeChoicesFrom('dark')).toEqual(DEFAULT_CHOICES)
    expect(themeChoicesFrom({ appearance: 'sepia', light: 7, dark: '', themeCss: 'no' })).toEqual(
      DEFAULT_CHOICES,
    )
    expect(themeChoicesFrom({ appearance: 'dark', light: '../../etc', dark: 'clay' })).toEqual({
      appearance: 'dark',
      light: undefined,
      dark: 'clay',
      themeCss: true,
    })
  })

  test('theme CSS is on until it is switched off', () => {
    expect(DEFAULT_CHOICES.themeCss).toBe(true)
    expect(themeChoicesFrom({ appearance: 'dark', themeCss: false }).themeCss).toBe(false)
  })

  test('the appearance alone, as it was mirrored before themes, still reads', () => {
    expect(themeChoicesFrom({ appearance: 'dark' })).toEqual({ ...DEFAULT_CHOICES, appearance: 'dark' })
  })
})

describe('what the desktop app keeps', () => {
  const kept = (changes: Partial<ThemesState> = {}): ThemesState => ({
    themes: [],
    unreadable: [],
    imageStamps: {},
    choices: DEFAULT_CHOICES,
    ...changes,
  })
  const broken = { folder: 'paper', problems: [{ key: 'theme.json', message: 'theme.json: is not JSON.' }] }

  test('a page can pick the built-in themes, then the person’s own', () => {
    expect(themesOf(kept({ themes: [LIGHT_ONLY, DARK_ONLY] })).map((theme) => theme.id)).toEqual([
      ...BUILT_IN_THEMES.map((theme) => theme.id),
      'paper',
      'midnight',
    ])
  })

  test('an unreadable theme in use is named for the appearances it was drawn in', () => {
    expect(unreadableInUse(kept({ unreadable: [broken], choices: choices({ light: 'paper' }) }))).toEqual([
      { appearance: 'light', theme: broken },
      { appearance: 'dark', theme: broken },
    ])
    expect(
      unreadableInUse(kept({ unreadable: [broken], choices: choices({ light: 'paper', dark: 'etlo' }) })),
    ).toEqual([{ appearance: 'light', theme: broken }])
  })

  test('an unreadable theme nobody picked is in use nowhere', () => {
    expect(unreadableInUse(kept({ unreadable: [broken], choices: choices({ light: 'clay' }) }))).toEqual([])
  })

  test('an unreadable folder sharing a built-in theme id falls back to the stock look instead of drawing the built-in theme', () => {
    const colliding = {
      folder: 'blueprint',
      problems: [{ key: 'id', message: 'id: "blueprint" is a built-in theme\'s id.' }],
    }
    const drawn = drawnThemes(choices({ light: 'blueprint', dark: 'blueprint' }), BUILT_IN_THEMES, [
      colliding,
    ])
    expect(drawn.light.id).toBe(STOCK_THEME.id)
    expect(drawn.dark.id).toBe(STOCK_THEME.id)
    const options = themeOptions(choices({ light: 'blueprint' }), BUILT_IN_THEMES, 'light', [colliding])
    expect(options.find((option) => option.chosen)?.theme.id).toBe(STOCK_THEME.id)
  })
})
