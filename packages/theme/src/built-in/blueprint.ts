import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'
import { blueprintSvg } from './scenes/blueprint'

const SERIES = {
  'chart-1': '#cfe0f5',
  'chart-2': '#f2c14e',
  'chart-3': '#ff98aa',
  'chart-4': '#7ce0c3',
  'chart-5': '#c3b1ff',
} as const

export const BLUEPRINT_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'blueprint',
  name: 'Blueprint',
  seeds: { accent: '#f2c14e', contrast: DEFAULT_CONTRAST },
  fonts: { heading: 'Geist Mono' },
  dark: {
    seeds: { background: '#0c2444' },
    colors: SERIES,
    backdrop: { scene: blueprintSvg(), blur: 0, tint: 80 },
  },
}
