import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'
import { bubblegumFizzSvg } from './scenes/bubblegum-fizz'

const SERIES = {
  light: {
    'chart-1': '#c92777',
    'chart-2': '#8153cc',
    'chart-3': '#197c4e',
    'chart-4': '#986100',
    'chart-5': '#1171b2',
  },
  dark: {
    'chart-1': '#ff6fb1',
    'chart-2': '#b58cff',
    'chart-3': '#5fc98f',
    'chart-4': '#ffb454',
    'chart-5': '#7fd0ff',
  },
} as const

export const BUBBLEGUM_FIZZ_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'bubblegum-fizz',
  name: 'Bubblegum Fizz',
  seeds: { accent: '#e0408a', contrast: DEFAULT_CONTRAST },
  fonts: { interface: 'Nunito' },
  light: {
    seeds: { background: '#f9e1ea' },
    colors: { card: '#fff4f8', ...SERIES.light },
    backdrop: { scene: bubblegumFizzSvg('light'), blur: 0, tint: 80 },
  },
  dark: {
    seeds: { background: '#22101b' },
    colors: { card: '#341a29', ...SERIES.dark },
    backdrop: { scene: bubblegumFizzSvg('dark'), blur: 0, tint: 80 },
  },
}
