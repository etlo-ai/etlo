import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  light: {
    'chart-1': '#b34c2c',
    'chart-2': '#793c70',
    'chart-3': '#517534',
    'chart-4': '#b08f2e',
    'chart-5': '#2c70a0',
  },
  dark: {
    'chart-1': '#df6f47',
    'chart-2': '#a6619d',
    'chart-3': '#5ba76b',
    'chart-4': '#9d7119',
    'chart-5': '#4e93c8',
  },
} as const

export const CLAY_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'clay',
  name: 'Clay',
  seeds: { accent: '#b4532f', contrast: DEFAULT_CONTRAST },
  light: { seeds: { background: '#fbf7f1' }, colors: SERIES.light },
  dark: { seeds: { background: '#1d1a17', accent: '#e08a5e' }, colors: SERIES.dark },
}
