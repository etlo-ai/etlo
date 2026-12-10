import {
  cssVariables,
  resolveTheme,
  type ResolvedBackdrop,
  type ResolveOptions,
  type Theme,
  type ThemeAppearance,
} from '@etlo/theme'

export interface ThemePaint {
  light: Record<string, string>
  dark: Record<string, string>
  backdrops: Record<ThemeAppearance, ResolvedBackdrop | undefined>
}

export function themePaint(light: Theme, dark: Theme, options?: ResolveOptions): ThemePaint {
  const resolved = { light: resolveTheme(light, 'light', options), dark: resolveTheme(dark, 'dark', options) }
  return {
    light: cssVariables(resolved.light),
    dark: cssVariables(resolved.dark),
    backdrops: { light: resolved.light.backdrop, dark: resolved.dark.backdrop },
  }
}
