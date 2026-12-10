import type { Color } from './color'

export type ThemeAppearance = 'light' | 'dark'

interface StockColors {
  light: string
  dark: string
}

export interface Seeds {
  background: Color
  accent: Color
  contrast: number
}

export interface WorkingOut {
  seeds: Seeds
  on: readonly Color[]
  stock: Color
  earlier: (name: string) => Color
}

export type FromSeeds = (given: WorkingOut) => Color

interface SurfaceRole {
  name: string
  kind: 'surface'
  fromSeeds: FromSeeds
  stock: StockColors
}

export interface DrawnRole {
  name: string
  kind: 'text' | 'mark'
  on: readonly string[]
  // WCAG: a contrast ratio as WCAG 2 defines it, from 1 (the same color) to 21 (black on white).
  contrast: number
  hueApartFrom?: readonly string[]
  apartFrom?: readonly string[]
  fromSeeds: FromSeeds
  stock: StockColors
}

export const STATUS_HUE_GAP = 45

export const STATUS_CHROMA = 0.08

export type ColorRole = SurfaceRole | DrawnRole

export const CONTRAST = {
  text: 4.5,
  mark: 3,
  asPicked: 1,
} as const

export const TOLD_APART = 0.15

export const DEFAULT_CONTRAST = 50

const WCAG_ENHANCED_TEXT_CONTRAST = 7

export function contrastTarget(contrast: number, seed: number) {
  if (contrast <= CONTRAST.asPicked || seed <= DEFAULT_CONTRAST) return contrast
  const raised = (seed - DEFAULT_CONTRAST) / (100 - DEFAULT_CONTRAST)
  return contrast * (1 + raised * (WCAG_ENHANCED_TEXT_CONTRAST / CONTRAST.text - 1))
}
