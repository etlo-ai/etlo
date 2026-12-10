import { inScreenRange, parseColor } from './color'
import type { ThemeAppearance } from './role'
import { STOCK_THEME } from './stock'
import type { Theme } from './theme'

export interface ColorParts {
  l: number
  c: number
  h: number
  alpha?: number
}

export interface ColorPartsOptions {
  translucent?: boolean
}

export function colorParts(text: string, options: ColorPartsOptions = {}): ColorParts | undefined {
  const color = parseColor(text.trim())
  if (!color) return undefined
  if (color.alpha === 1) return { l: color.l, c: color.c, h: color.h }
  return options.translucent ? { l: color.l, c: color.c, h: color.h, alpha: color.alpha } : undefined
}

function roundedDownToStayInRange(value: number, places: number) {
  const scale = 10 ** places
  return Math.floor(value * scale + 1e-9) / scale
}

export function colorText(parts: ColorParts): string {
  const l = Math.round(Math.min(1, Math.max(0, parts.l)) * 1000) / 1000
  const h = Math.round((((parts.h % 360) + 360) % 360) * 10) / 10
  const { c } = inScreenRange({ l, c: Math.max(0, parts.c), h, alpha: 1 })
  const alpha = Math.round(Math.min(1, Math.max(0, parts.alpha ?? 1)) * 1000) / 1000
  return `oklch(${l} ${roundedDownToStayInRange(c, 3)} ${h}${alpha < 1 ? ` / ${alpha}` : ''})`
}

export function withVariant(theme: Theme, appearance: ThemeAppearance): Theme {
  if (theme[appearance]) return theme
  const other = theme[appearance === 'light' ? 'dark' : 'light']
  const stockVariant = STOCK_THEME[appearance]
  const stockPage = stockVariant && colorParts(stockVariant.seeds.background)
  if (!stockPage) throw new Error(`STOCK_THEME is missing a valid ${appearance} background`)
  const page = (other && colorParts(other.seeds.background)) ?? stockPage
  const background = colorText({ l: stockPage.l, c: page.c, h: page.h })
  return { ...theme, [appearance]: { seeds: { background }, colors: {} } }
}
