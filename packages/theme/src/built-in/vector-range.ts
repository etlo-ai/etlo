import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'
import { vectorRangeSvg } from './scenes/vector-range'

const SERIES = {
  'chart-1': '#9ff0dc',
  'chart-2': '#ffb454',
  'chart-3': '#4fc6a7',
  'chart-4': '#ff92b5',
  'chart-5': '#d3caff',
} as const

export const VECTOR_RANGE_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'vector-range',
  name: 'Vector Range',
  seeds: { accent: '#3fb89a', contrast: DEFAULT_CONTRAST },
  dark: {
    seeds: { background: '#0e2f27' },
    colors: SERIES,
    backdrop: { scene: vectorRangeSvg(), blur: 0, tint: 80 },
  },
}
