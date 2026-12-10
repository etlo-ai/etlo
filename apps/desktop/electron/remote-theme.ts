import { drawnThemes, themesOf, type ThemesState } from '../shared/theme-choices'
import { themePaint } from '../shared/theme-paint'

export interface RemoteLook {
  css: string
  dark: boolean
}

const VARIABLE = /^--[a-z0-9-]+$/
const BREAKS_OUT = /[;{}\\@!<>]|\/\*/

export interface RemoteLookOptions {
  dark: boolean
  moreContrast?: boolean
}

export function remoteLook(state: ThemesState, { dark, moreContrast }: RemoteLookOptions): RemoteLook {
  const { light, dark: darkTheme } = drawnThemes(state.choices, themesOf(state), state.unreadable)
  const variables = themePaint(light, darkTheme, { moreContrast })[dark ? 'dark' : 'light']
  const declarations = Object.entries(variables)
    .filter(([name, value]) => VARIABLE.test(name) && !BREAKS_OUT.test(value))
    .map(([name, value]) => `  ${name}: ${value} !important;`)
  const css = [
    ':root {',
    `  color-scheme: ${dark ? 'dark' : 'light'} !important;`,
    ...declarations,
    '}',
  ].join('\n')
  return { css, dark }
}
