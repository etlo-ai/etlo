import { DEFAULT_CONTRAST } from '../role'
import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  'chart-1': '#5a9cff',
  'chart-2': '#3bc896',
  'chart-3': '#e6ac45',
  'chart-4': '#b185ff',
  'chart-5': '#ef6f8c',
} as const

export const NEUTRAL_DARK_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'neutral-dark',
  name: 'Neutral Dark',
  seeds: { accent: '#eceff3', contrast: DEFAULT_CONTRAST },
  dark: {
    seeds: { background: '#121417', accent: '#eceff3' },
    colors: {
      sidebar: '#0d0f12',
      card: '#1c1f24',
      popover: '#22262c',
      secondary: '#272b31',
      muted: '#272b31',
      message: '#272b31',
      accent: '#272b31',
      foreground: '#f2f4f7',
      'card-foreground': '#f2f4f7',
      'popover-foreground': '#f2f4f7',
      'secondary-foreground': '#f2f4f7',
      'accent-foreground': '#f2f4f7',
      'sidebar-foreground': '#f2f4f7',
      'sidebar-accent': '#272b31',
      'sidebar-accent-foreground': '#f2f4f7',
      'message-foreground': '#f2f4f7',
      'muted-foreground': '#969da8',
      'chart-axis': '#a0a7b2',
      'primary-foreground': '#121417',
      'sidebar-primary-foreground': '#121417',
      ring: '#6e7681',
      'sidebar-ring': '#6e7681',
      'popover-outline': '#383b41',
      link: '#6ea8ff',
      ...SERIES,
    },
  },
}
