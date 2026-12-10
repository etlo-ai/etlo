import { CONTRAST, type ColorRole, type FromSeeds } from '../role'
import { inColorOf, isLight, stock, strongText } from '../seeded'

const inverted: FromSeeds = ({ seeds: { background } }) => ({
  ...background,
  l: isLight(background) ? 0.17 : 0.985,
  c: Math.min(background.c, 0.03),
})

const PAGE = ['background', 'card', 'popover'] as const

export const STATUS_ROLES = [
  {
    name: 'destructive',
    kind: 'mark',
    on: PAGE,
    contrast: CONTRAST.mark,
    fromSeeds: stock,
    stock: { light: '#cf222e', dark: 'oklch(0.704 0.191 22.216)' },
  },
  {
    name: 'destructive-foreground',
    kind: 'text',
    on: PAGE,
    contrast: CONTRAST.text,
    fromSeeds: inColorOf('destructive'),
    stock: { light: '#cf222e', dark: 'oklch(0.704 0.191 22.216)' },
  },
  {
    name: 'success',
    kind: 'mark',
    on: ['background', 'card', 'popover', 'sidebar'],
    contrast: CONTRAST.mark,
    hueApartFrom: ['destructive'],
    fromSeeds: stock,
    stock: { light: '#1a7f37', dark: 'oklch(0.696 0.17 162.48)' },
  },
  {
    name: 'success-foreground',
    kind: 'text',
    on: PAGE,
    contrast: CONTRAST.text,
    fromSeeds: inColorOf('success'),
    stock: { light: '#1a7f37', dark: 'oklch(0.696 0.17 162.48)' },
  },
  {
    name: 'info',
    kind: 'mark',
    on: ['background', 'card', 'popover', 'sidebar'],
    contrast: CONTRAST.mark,
    fromSeeds: stock,
    stock: { light: 'oklch(0.606 0.25 292.717)', dark: 'oklch(0.606 0.25 292.717)' },
  },
  {
    name: 'info-foreground',
    kind: 'text',
    on: PAGE,
    contrast: CONTRAST.text,
    fromSeeds: inColorOf('info'),
    stock: { light: '#8a4fff', dark: '#a07dff' },
  },
  {
    name: 'warning',
    kind: 'mark',
    on: ['background', 'card', 'popover', 'sidebar'],
    contrast: CONTRAST.mark,
    hueApartFrom: ['destructive', 'success'],
    fromSeeds: stock,
    stock: { light: '#9a6700', dark: 'oklch(0.795 0.184 86.047)' },
  },
  {
    name: 'warning-foreground',
    kind: 'text',
    on: PAGE,
    contrast: CONTRAST.text,
    fromSeeds: inColorOf('warning'),
    stock: { light: '#9a6700', dark: 'oklch(0.815 0.165 84)' },
  },
  {
    name: 'invert',
    kind: 'surface',
    fromSeeds: inverted,
    stock: { light: '#1f2328', dark: '#f2f4f7' },
  },
  {
    name: 'invert-foreground',
    kind: 'text',
    on: ['invert'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#ffffff', dark: '#0d0f12' },
  },
] as const satisfies readonly ColorRole[]
