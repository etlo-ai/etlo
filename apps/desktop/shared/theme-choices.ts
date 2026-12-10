import {
  BUILT_IN_THEMES,
  STOCK_THEME,
  isThemeId,
  type Theme,
  type ThemeAppearance,
  type ThemeProblem,
} from '@etlo/theme'
import {
  DEFAULT_APPEARANCE,
  readAppearance,
  saveAppearance,
  type Appearance,
  type AppearanceStorage,
} from './appearance'

export interface ThemeChoices {
  appearance: Appearance
  light: string | undefined
  dark: string | undefined
  themeCss: boolean
}

export const STOCK_DARK_NAME = 'Obsidian & Iris'

export function themeDisplayName(theme: Pick<Theme, 'id' | 'name'>, appearance: ThemeAppearance): string {
  return theme.id === STOCK_THEME.id && appearance === 'dark' ? STOCK_DARK_NAME : theme.name
}

export const DEFAULT_CHOICES: ThemeChoices = {
  appearance: DEFAULT_APPEARANCE,
  light: undefined,
  dark: undefined,
  themeCss: true,
}

export interface UnreadableTheme {
  folder: string
  problems: ThemeProblem[]
}

export interface ThemesState {
  themes: Theme[]
  unreadable: UnreadableTheme[]
  choices: ThemeChoices
  imageStamps: Record<string, string>
}

export function themesOf(kept: ThemesState): Theme[] {
  return [...BUILT_IN_THEMES, ...kept.themes]
}

export interface UnreadableInUse {
  appearance: ThemeAppearance
  theme: UnreadableTheme
}

export function unreadableInUse(kept: ThemesState): UnreadableInUse[] {
  const { choices, unreadable } = kept
  return APPEARANCES.flatMap((appearance) => {
    const id = choices[appearance] ?? choices[appearance === 'light' ? 'dark' : 'light']
    const theme = unreadable.find((folder) => folder.folder === id)
    return theme ? [{ appearance, theme }] : []
  })
}

const THEME_KEYS = { light: 'etlo:light-theme', dark: 'etlo:dark-theme' } as const

const THEME_CSS_KEY = 'etlo:theme-css'

const APPEARANCES = ['light', 'dark'] as const

export function offeredThemes(themes: readonly Theme[], appearance: ThemeAppearance): Theme[] {
  return themes.filter((theme) => theme[appearance] !== undefined)
}

export function drawnThemes(
  choices: ThemeChoices,
  themes: readonly Theme[],
  unreadable: readonly UnreadableTheme[] = [],
): Record<ThemeAppearance, Theme> {
  const drawnIn = (appearance: ThemeAppearance) => {
    const id = choices[appearance] ?? choices[appearance === 'light' ? 'dark' : 'light']
    if (id !== undefined && unreadable.some((folder) => folder.folder === id)) return STOCK_THEME
    return offeredThemes(themes, appearance).find((theme) => theme.id === id) ?? STOCK_THEME
  }
  return { light: drawnIn('light'), dark: drawnIn('dark') }
}

export interface PreviewedTheme {
  theme: Theme
  appearance: ThemeAppearance | undefined
  images?: Record<string, string>
}

export function previewedThemes(
  drawn: Record<ThemeAppearance, Theme>,
  previewed: PreviewedTheme | undefined,
): Record<ThemeAppearance, Theme> {
  if (!previewed) return drawn
  const { theme } = previewed
  return { light: theme.light ? theme : drawn.light, dark: theme.dark ? theme : drawn.dark }
}

export interface ThemeOption {
  theme: Theme
  chosen: boolean
}

export function themeOptions(
  choices: ThemeChoices,
  themes: readonly Theme[],
  appearance: ThemeAppearance,
  unreadable: readonly UnreadableTheme[] = [],
): ThemeOption[] {
  const drawn = drawnThemes(choices, themes, unreadable)[appearance]
  return offeredThemes(themes, appearance).map((theme) => ({ theme, chosen: theme.id === drawn.id }))
}

export function readThemeChoices(storage: AppearanceStorage): ThemeChoices {
  const picked = (appearance: ThemeAppearance) => {
    const id = storage.read(THEME_KEYS[appearance])
    return isThemeId(id) ? id : undefined
  }
  return {
    appearance: readAppearance(storage),
    light: picked('light'),
    dark: picked('dark'),
    themeCss: storage.read(THEME_CSS_KEY) !== 'off',
  }
}

export function saveThemeChoices(storage: AppearanceStorage, choices: ThemeChoices) {
  saveAppearance(storage, choices.appearance)
  for (const appearance of APPEARANCES) storage.write(THEME_KEYS[appearance], choices[appearance] ?? null)
  storage.write(THEME_CSS_KEY, choices.themeCss ? null : 'off')
}

export function themeChoicesFrom(value: unknown): ThemeChoices {
  const held = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {}
  const { appearance, light, dark, themeCss } = held
  return {
    appearance:
      appearance === 'system' || appearance === 'light' || appearance === 'dark'
        ? appearance
        : DEFAULT_CHOICES.appearance,
    light: isThemeId(light) ? light : undefined,
    dark: isThemeId(dark) ? dark : undefined,
    themeCss: themeCss !== false,
  }
}
