export type FontUse = 'interface' | 'code' | 'heading'

type StockFontUse = Exclude<FontUse, 'heading'>

const FONT_NAME_LENGTH = 64

const FONT_NAME = /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} ._-]*[\p{L}\p{M}\p{N}.])?$/u

export function isFontName(value: unknown): value is string {
  return typeof value === 'string' && value.length <= FONT_NAME_LENGTH && FONT_NAME.test(value)
}

export const FONT_NAME_FORM = `a font's family name of at most ${FONT_NAME_LENGTH} characters, such as "Source Serif 4": letters, digits, spaces, hyphens, dots and underscores, with no quotes, commas or brackets`

type FontKind = 'text' | 'monospace' | 'display'

export interface BundledFont {
  name: string
  kind: FontKind
  family: string
}

export const BUNDLED_FONTS: readonly BundledFont[] = [
  { name: 'Geist', kind: 'text', family: 'Geist Variable' },
  { name: 'Inter', kind: 'text', family: 'Inter' },
  { name: 'Source Serif 4', kind: 'text', family: 'Source Serif 4' },
  { name: 'Geist Mono', kind: 'monospace', family: 'Geist Mono' },
  { name: 'JetBrains Mono', kind: 'monospace', family: 'JetBrains Mono' },
  { name: 'Nunito', kind: 'text', family: 'Nunito' },
  { name: 'Fraunces', kind: 'display', family: 'Fraunces' },
  { name: 'Doto', kind: 'display', family: 'Doto' },
]

const OFFERED_KINDS: Record<FontUse, readonly FontKind[]> = {
  interface: ['text'],
  code: ['monospace'],
  heading: ['text', 'monospace', 'display'],
}

export function offeredFor(use: FontUse): readonly BundledFont[] {
  return BUNDLED_FONTS.filter((font) => OFFERED_KINDS[use].includes(font.kind))
}

export const STOCK_FONTS: Record<StockFontUse, string> = {
  interface: 'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, sans-serif',
  code: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace',
}

export interface ResolvedFont {
  named?: string
  from: 'bundled' | 'installed' | 'stock' | 'missing'
  family: string
}

export type FontInstalled = (name: string) => boolean

export function resolveFont(
  named: string | undefined,
  stock: string,
  installed: FontInstalled = () => true,
): ResolvedFont {
  if (named === undefined) return { from: 'stock', family: stock }
  const bundled = BUNDLED_FONTS.find((font) => font.name === named)
  if (bundled) return { named, from: 'bundled', family: `"${bundled.family}", ${stock}` }
  if (installed(named)) return { named, from: 'installed', family: `"${named}", ${stock}` }
  return { named, from: 'missing', family: stock }
}
