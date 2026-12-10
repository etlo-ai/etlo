import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  'chart-1': '#5de4c7',
  'chart-2': '#d0679d',
  'chart-3': '#add7ff',
  'chart-4': '#7390aa',
  'chart-5': '#fffac2',
} as const

const STATUS = {
  destructive: '#d0679d',
  'destructive-foreground': '#d0679d',
  success: '#5de4c7',
  'success-foreground': '#5de4c7',
  info: 'oklch(0.606 0.25 292.717)',
  'info-foreground': '#9367ff',
  warning: '#fffac2',
  'warning-foreground': '#fffac2',
} as const

const CODE = {
  code: '#171922',
  'code-foreground': '#a6accd',
  'code-keyword': '#91b4d5',
  'code-string': '#5de4c7',
  'code-number': '#5de4c7',
  'code-function': '#add7ff',
  'code-comment': '#767c9d',
  'code-tag': '#5de4c7',
  'code-variable': '#e4f0fb',
  'code-invalid': '#d0679d',
} as const

export const POIMANDRES_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'poimandres',
  name: 'Poimandres',
  seeds: { accent: '#5de4c7', contrast: 45 },
  dark: {
    seeds: { background: '#1b1e28' },
    colors: {
      foreground: '#e4f0fb',
      card: '#1e212c',
      'card-foreground': '#e4f0fb',
      popover: '#1e212c',
      'popover-foreground': '#e4f0fb',
      primary: '#5de4c7',
      'primary-foreground': '#171922',
      secondary: '#232633',
      'secondary-foreground': '#e4f0fb',
      muted: '#252836',
      'muted-foreground': '#a6accd',
      accent: '#2a2e3b',
      'accent-foreground': '#e4f0fb',
      ring: '#767c9d',
      link: '#add7ff',
      'popover-outline': '#2b2e3c',
      sidebar: '#13151d',
      'sidebar-foreground': '#a6accd',
      'sidebar-primary': '#5de4c7',
      'sidebar-primary-foreground': '#171922',
      'sidebar-accent': '#252836',
      'sidebar-accent-foreground': '#e4f0fb',
      'sidebar-ring': '#767c9d',
      message: '#232633',
      'message-foreground': '#e4f0fb',
      'chart-axis': '#8086a8',
      ...STATUS,
      ...CODE,
      ...SERIES,
    },
  },
}
