import { THEME_VERSION, WORKING_OUT_VERSION, type Theme } from '../theme'

const SERIES = {
  'chart-1': '#8498ff',
  'chart-2': '#4fd1b5',
  'chart-3': '#ebb562',
  'chart-4': '#e37fa4',
  'chart-5': '#6ec2f7',
} as const

export const OBSIDIAN_IRIS_THEME: Theme = {
  version: THEME_VERSION,
  workingOut: WORKING_OUT_VERSION,
  id: 'obsidian-iris',
  name: 'Obsidian & Iris',
  seeds: { accent: '#8ea0ff', contrast: 45 },
  dark: {
    seeds: { background: '#14161f', accent: '#8ea0ff' },
    colors: {
      sidebar: '#0e0f15',
      card: '#1e212e',
      popover: '#252838',
      secondary: '#2a2e3f',
      muted: '#2a2e3f',
      message: '#2f3345',
      accent: '#2a2e3f',
      foreground: '#edf0f7',
      'card-foreground': '#edf0f7',
      'popover-foreground': '#edf0f7',
      'secondary-foreground': '#edf0f7',
      'accent-foreground': '#edf0f7',
      'sidebar-foreground': '#edf0f7',
      'sidebar-accent': '#2a2e3f',
      'sidebar-accent-foreground': '#edf0f7',
      'muted-foreground': '#979cb3',
      'chart-axis': '#a5aac0',
      'primary-foreground': '#0f1221',
      'sidebar-primary-foreground': '#0f1221',
      link: '#9eaeff',
      ...SERIES,
    },
  },
}
