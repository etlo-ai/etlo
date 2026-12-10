import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'
import { halftoneDawnSvg, halftoneDuskSvg } from './scenes/halftone-dawn'

const SERIES = {
  light: {
    'chart-1': '#bc4928',
    'chart-2': '#4a6ea6',
    'chart-3': '#005e54',
    'chart-4': '#936500',
    'chart-5': '#8a4f8c',
  },
  dark: {
    'chart-1': '#ff8f67',
    'chart-2': '#99ade1',
    'chart-3': '#6ddbc3',
    'chart-4': '#d9a64a',
    'chart-5': '#d39bd3',
  },
} as const

export const HALFTONE_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'halftone',
  name: 'Halftone',
  seeds: { accent: '#d45c3d', contrast: DEFAULT_CONTRAST },
  fonts: { heading: 'Fraunces' },
  light: {
    seeds: { background: '#f6ead9' },
    colors: SERIES.light,
    backdrop: { scene: halftoneDawnSvg(), blur: 0, tint: 80 },
  },
  dark: {
    seeds: { background: '#1f2336', accent: '#d9603a' },
    colors: SERIES.dark,
    backdrop: { scene: halftoneDuskSvg(), blur: 0, tint: 80 },
  },
}
