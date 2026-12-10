import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  'chart-1': '#33a0d0',
  'chart-2': '#dc6574',
  'chart-3': '#b48c10',
  'chart-4': '#9c6ccf',
  'chart-5': '#048e63',
} as const

export const MIDNIGHT_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'midnight',
  name: 'Midnight',
  seeds: { accent: '#5cc8ff', contrast: DEFAULT_CONTRAST },
  dark: { seeds: { background: '#0e1525' }, colors: SERIES },
}
