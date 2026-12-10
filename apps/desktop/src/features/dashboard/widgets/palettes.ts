import { PALETTES as NAMED_PALETTES, type PaletteId } from '@etlo/theme'
import type { WidgetPalette } from '~/lib/engine'

export interface PaletteOption {
  name: string
  tonal: boolean
}

export const PALETTES: Record<WidgetPalette, PaletteOption> = {
  default: { name: 'Default', tonal: false },
  ...NAMED_PALETTES,
}

export const PALETTE_IDS = Object.keys(PALETTES) as WidgetPalette[]

export const CHART_COLORS = [1, 2, 3, 4, 5].map((n) => `var(--chart-${n})`)

export interface PaletteScope {
  'data-palette'?: PaletteId
}

export function paletteScope(palette: WidgetPalette | undefined): PaletteScope {
  if (palette === undefined || palette === 'default') return {}
  return { 'data-palette': palette }
}
