import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  light: {
    'chart-1': '#784acb',
    'chart-2': '#209a93',
    'chart-3': '#016393',
    'chart-4': '#ba7e2e',
    'chart-5': '#c6528d',
  },
  dark: {
    'chart-1': '#927cea',
    'chart-2': '#43a890',
    'chart-3': '#2578aa',
    'chart-4': '#be8732',
    'chart-5': '#d76695',
  },
} as const

export const LILAC_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'lilac',
  name: 'Lilac',
  seeds: { accent: '#7c4dd6', contrast: 25 },
  light: { seeds: { background: 'oklch(0.97 0.03 300)' }, colors: SERIES.light },
  dark: { seeds: { background: 'oklch(0.19 0.03 300)', accent: '#b493ff' }, colors: SERIES.dark },
}
