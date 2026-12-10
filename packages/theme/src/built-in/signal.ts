import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const OKABE_ITO_STATUS = { destructive: '#d55e00', warning: '#f0e442', success: '#0072b2' } as const

const SERIES = {
  light: {
    'chart-1': '#3c56ac',
    'chart-2': '#7e3e1c',
    'chart-3': '#008777',
    'chart-4': '#a2780a',
    'chart-5': '#9875bd',
  },
  dark: {
    'chart-1': '#8e91ff',
    'chart-2': '#e59a65',
    'chart-3': '#00ced6',
    'chart-4': '#a38800',
    'chart-5': '#a66db2',
  },
} as const

export const SIGNAL_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'signal',
  name: 'Signal',
  seeds: { accent: '#3b4fd8', contrast: 70 },
  light: { seeds: { background: '#f6f7f9' }, colors: { ...OKABE_ITO_STATUS, ...SERIES.light } },
  dark: {
    seeds: { background: '#14161a', accent: '#8c9bff' },
    colors: { ...OKABE_ITO_STATUS, success: '#56b4e9', ...SERIES.dark },
  },
}
