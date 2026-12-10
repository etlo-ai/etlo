import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'
import { departureBoardSvg } from './scenes/departure-board'

const SERIES = {
  'chart-1': '#f2a53a',
  'chart-2': '#5fd0b8',
  'chart-3': '#ff7a5c',
  'chart-4': '#c39bff',
  'chart-5': '#a3d5ff',
} as const

export const DEPARTURE_BOARD_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'departure-board',
  name: 'Departure Board',
  seeds: { accent: '#ee8f1c', contrast: DEFAULT_CONTRAST },
  fonts: { heading: 'Doto' },
  dark: {
    seeds: { background: '#1a120b' },
    colors: SERIES,
    backdrop: { scene: departureBoardSvg(), blur: 0, tint: 80 },
  },
}
