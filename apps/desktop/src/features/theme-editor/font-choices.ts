import { BUNDLED_FONTS, STOCK_FONTS, offeredFor, type FontUse, type ResolvedFont } from '@etlo/theme'

interface FontChoice {
  name: string | undefined
  label: string
  family: string
}

export interface FontGroup {
  label: string
  items: FontChoice[]
}

export const STOCK_FONT_LABELS: Record<FontUse, string> = {
  interface: 'System (stock)',
  code: 'System monospace (stock)',
  heading: 'Same as the interface',
}

const STOCK_FAMILIES: Record<FontUse, string> = {
  ...STOCK_FONTS,
  heading: 'var(--font-interface)',
}

export const FONT_GROUP_LABELS = {
  bundled: 'Bundled: draws on every machine',
  installed: 'On this machine only',
} as const

export function fontChoices(use: FontUse, typed: string, installed: readonly string[]): FontGroup[] {
  const stock = STOCK_FAMILIES[use]
  const offered = offeredFor(use)
  const bundled: FontChoice[] = [
    { name: undefined, label: STOCK_FONT_LABELS[use], family: stock },
    ...offered.map((font) => ({ name: font.name, label: font.name, family: `"${font.family}", ${stock}` })),
  ]
  const bundledNames = new Set(BUNDLED_FONTS.map((font) => font.name.toLowerCase()))
  const local = installed
    .filter((name) => !bundledNames.has(name.toLowerCase()))
    .map((name) => ({ name, label: name, family: `"${name}", ${stock}` }))
  const query = typed.trim().toLowerCase()
  const exact = [...bundled, ...local].some((choice) => choice.name?.toLowerCase() === query)
  const shown = (choices: FontChoice[]) =>
    query === '' || exact ? choices : choices.filter((choice) => choice.label.toLowerCase().includes(query))
  return [
    { label: FONT_GROUP_LABELS.bundled, items: shown(bundled) },
    { label: FONT_GROUP_LABELS.installed, items: shown(local) },
  ].filter((group) => group.items.length > 0)
}

export type InstalledFonts =
  | { listed: true; families: readonly string[] }
  | { listed: false; families: readonly [] }

export function installedFonts(families: readonly string[] | undefined): InstalledFonts {
  return families === undefined ? { listed: false, families: [] } : { listed: true, families }
}

export function noFontText(installed: InstalledFonts) {
  return installed.listed ? 'No font of that name here.' : 'Not bundled. Type an installed font’s name.'
}

export function fontSourceNote(use: FontUse, from: ResolvedFont['from']): string | undefined {
  if (from === 'installed') return 'On this machine only: elsewhere it draws in the fallback font.'
  if (from === 'missing') {
    return use === 'heading'
      ? 'Not installed. Using the interface font.'
      : 'Not installed. Using the stock font.'
  }
  return undefined
}
