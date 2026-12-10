import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  'chart-1': '#56cfb6',
  'chart-2': '#e38c5e',
  'chart-3': '#76b2f0',
  'chart-4': '#e2c05c',
  'chart-5': '#c98ee3',
} as const

export const WARM_CHARCOAL_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'warm-charcoal',
  name: 'Warm Charcoal',
  seeds: { accent: '#56cfb6', contrast: 45 },
  dark: {
    seeds: { background: '#171715', accent: '#56cfb6' },
    colors: {
      sidebar: '#111110',
      card: '#22211e',
      popover: '#292824',
      secondary: '#2e2d29',
      muted: '#2e2d29',
      message: '#363531',
      accent: '#2e2d29',
      foreground: '#f0eee8',
      'card-foreground': '#f0eee8',
      'popover-foreground': '#f0eee8',
      'secondary-foreground': '#f0eee8',
      'accent-foreground': '#f0eee8',
      'sidebar-foreground': '#f0eee8',
      'sidebar-accent': '#2e2d29',
      'sidebar-accent-foreground': '#f0eee8',
      'muted-foreground': '#a19e95',
      'chart-axis': '#aeaba2',
      'primary-foreground': '#111614',
      'sidebar-primary-foreground': '#111614',
      link: '#76d7c4',
      ...SERIES,
    },
  },
}
