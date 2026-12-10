import { CONTRAST, type ColorRole, type FromSeeds } from '../role'
import { accent, isLight, line, strongText, surface, type Amounts } from '../seeded'

function raisedOffSidebar(step: Amounts): FromSeeds {
  return ({ seeds: { background } }) =>
    isLight(background)
      ? { ...background, l: Math.max(0, background.l + step.onLight) }
      : { l: 1, c: 0, h: 0, alpha: step.onDark }
}

export const SIDEBAR_ROLES = [
  {
    name: 'sidebar',
    kind: 'surface',
    fromSeeds: surface({ onLight: -0.025, onDark: -0.03 }),
    stock: { light: '#fbfbfb', dark: '#0e0f15' },
  },
  {
    name: 'sidebar-foreground',
    kind: 'text',
    on: ['sidebar'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#0d0d0d', dark: '#edf0f7' },
  },
  {
    name: 'sidebar-primary',
    kind: 'surface',
    fromSeeds: accent,
    stock: { light: '#0d0d0d', dark: '#8ea0ff' },
  },
  {
    name: 'sidebar-primary-foreground',
    kind: 'text',
    on: ['sidebar-primary'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#ffffff', dark: '#0f1221' },
  },
  {
    name: 'sidebar-accent',
    kind: 'surface',
    fromSeeds: surface({ onLight: -0.055, onDark: 0.124 }),
    stock: { light: '#f2f2f2', dark: '#2a2e3f' },
  },
  {
    name: 'sidebar-accent-foreground',
    kind: 'text',
    on: ['sidebar-accent'],
    contrast: CONTRAST.text,
    fromSeeds: strongText,
    stock: { light: '#0d0d0d', dark: '#edf0f7' },
  },
  {
    name: 'sidebar-border',
    kind: 'mark',
    on: ['sidebar'],
    contrast: CONTRAST.asPicked,
    fromSeeds: line({ onLight: 0.09, onDark: 0.1 }),
    stock: { light: '#ebebeb', dark: 'oklch(1 0 0 / 10%)' },
  },
  {
    name: 'sidebar-ring',
    kind: 'mark',
    on: ['sidebar'],
    contrast: CONTRAST.asPicked,
    fromSeeds: accent,
    stock: { light: '#595959', dark: '#8ea0ff' },
  },
  {
    name: 'sidebar-raised',
    kind: 'mark',
    on: ['sidebar'],
    contrast: CONTRAST.asPicked,
    fromSeeds: raisedOffSidebar({ onLight: -0.04, onDark: 0.05 }),
    stock: { light: '#f4f4f4', dark: 'oklch(1 0 0 / 5%)' },
  },
  {
    name: 'sidebar-raised-hover',
    kind: 'mark',
    on: ['sidebar'],
    contrast: CONTRAST.asPicked,
    fromSeeds: raisedOffSidebar({ onLight: -0.06, onDark: 0.07 }),
    stock: { light: '#ededed', dark: 'oklch(1 0 0 / 7%)' },
  },
  {
    name: 'sidebar-raised-border',
    kind: 'mark',
    on: ['sidebar'],
    contrast: CONTRAST.asPicked,
    fromSeeds: line({ onLight: 0.11, onDark: 0.1 }),
    stock: { light: '#ebebeb', dark: 'oklch(1 0 0 / 10%)' },
  },
] as const satisfies readonly ColorRole[]
