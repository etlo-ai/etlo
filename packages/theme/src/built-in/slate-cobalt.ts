import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  'chart-1': '#5fa5ff',
  'chart-2': '#38c6bd',
  'chart-3': '#e8a855',
  'chart-4': '#c084f5',
  'chart-5': '#eb7588',
} as const

export const SLATE_COBALT_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'slate-cobalt',
  name: 'Slate & Cobalt',
  seeds: { accent: '#5fa5ff', contrast: 45 },
  dark: {
    seeds: { background: '#11161f', accent: '#5fa5ff' },
    colors: {
      sidebar: '#0c1017',
      card: '#1b2230',
      popover: '#21293a',
      secondary: '#262f42',
      muted: '#262f42',
      message: '#2a3447',
      accent: '#262f42',
      foreground: '#eef2f7',
      'card-foreground': '#eef2f7',
      'popover-foreground': '#eef2f7',
      'secondary-foreground': '#eef2f7',
      'accent-foreground': '#eef2f7',
      'sidebar-foreground': '#eef2f7',
      'sidebar-accent': '#262f42',
      'sidebar-accent-foreground': '#eef2f7',
      'muted-foreground': '#95a1b5',
      'chart-axis': '#a2aec2',
      'primary-foreground': '#0b1220',
      'sidebar-primary-foreground': '#0b1220',
      link: '#7ab5ff',
      ...SERIES,
    },
  },
}
