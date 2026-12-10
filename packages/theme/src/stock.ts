import { DEFAULT_CONTRAST, type ThemeAppearance } from './role'
import { COLOR_ROLES, type ColorRoleName } from './roles'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme, type ThemeVariant } from './theme'

function stockColors(appearance: ThemeAppearance) {
  return Object.fromEntries(COLOR_ROLES.map((role) => [role.name, role.stock[appearance]])) as Record<
    ColorRoleName,
    string
  >
}

const LIGHT = stockColors('light')
const DARK = stockColors('dark')

function stockVariant(colors: Record<ColorRoleName, string>): ThemeVariant {
  return { seeds: { background: colors.background, accent: colors.primary }, colors }
}

export const STOCK_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'etlo',
  name: 'Etlo',
  seeds: { accent: LIGHT.primary, contrast: DEFAULT_CONTRAST },
  light: stockVariant(LIGHT),
  dark: stockVariant(DARK),
}
