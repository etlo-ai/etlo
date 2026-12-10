import { describe, expect, test } from 'bun:test'
import { STOCK_FONTS, type FontUse } from '@etlo/theme'
import { FONT_GROUP_LABELS, fontChoices, fontSourceNote, installedFonts, noFontText } from './font-choices'

const INSTALLED = ['Avenir Next', 'Helvetica Neue', 'Inter', 'Menlo']

const labels = (use: FontUse, typed: string, installed: readonly string[] = []) =>
  fontChoices(use, typed, installed).map((group) => [group.label, group.items.map((choice) => choice.label)])

describe('fontChoices', () => {
  test('offers the stock font first, then the bundled fonts made for the use', () => {
    expect(labels('interface', '')).toEqual([
      [FONT_GROUP_LABELS.bundled, ['System (stock)', 'Geist', 'Inter', 'Source Serif 4', 'Nunito']],
    ])
    expect(labels('code', '')).toEqual([
      [FONT_GROUP_LABELS.bundled, ['System monospace (stock)', 'Geist Mono', 'JetBrains Mono']],
    ])
  })

  test('headings are offered every bundled font, and by default follow the interface font', () => {
    const [bundled] = fontChoices('heading', '', [])
    expect(bundled!.items.map((choice) => choice.label)).toEqual([
      'Same as the interface',
      'Geist',
      'Inter',
      'Source Serif 4',
      'Geist Mono',
      'JetBrains Mono',
      'Nunito',
      'Fraunces',
      'Doto',
    ])
    expect(bundled!.items[0]).toEqual({
      name: undefined,
      label: 'Same as the interface',
      family: 'var(--font-interface)',
    })
  })

  test('the stock choice names no font and is drawn in the stock list', () => {
    const [stock] = fontChoices('code', '', [])[0]!.items
    expect(stock).toEqual({ name: undefined, label: 'System monospace (stock)', family: STOCK_FONTS.code })
  })

  test('a bundled choice is drawn in its own family, with the stock font behind it', () => {
    const [bundled] = fontChoices('interface', '', [])
    expect(bundled!.items.find((choice) => choice.name === 'Source Serif 4')?.family).toBe(
      `"Source Serif 4", ${STOCK_FONTS.interface}`,
    )
    expect(bundled!.items.find((choice) => choice.name === 'Geist')?.family).toBe(
      `"Geist Variable", ${STOCK_FONTS.interface}`,
    )
  })

  test('fonts on the machine follow in a group of their own, without the ones the app bundles', () => {
    const [, local] = fontChoices('interface', '', INSTALLED)
    expect(local!.label).toBe(FONT_GROUP_LABELS.installed)
    expect(local!.items.map((choice) => choice.label)).toEqual(['Avenir Next', 'Helvetica Neue', 'Menlo'])
    expect(local!.items[0]).toEqual({
      name: 'Avenir Next',
      label: 'Avenir Next',
      family: `"Avenir Next", ${STOCK_FONTS.interface}`,
    })
  })

  test('typed text narrows both groups to the labels that contain it, ignoring case, and drops an empty group', () => {
    expect(labels('code', 'JET', INSTALLED)).toEqual([[FONT_GROUP_LABELS.bundled, ['JetBrains Mono']]])
    expect(labels('interface', ' neue ', INSTALLED)).toEqual([
      [FONT_GROUP_LABELS.installed, ['Helvetica Neue']],
    ])
  })

  test('the name of a choice offers them all, so the list opened on a font set shows the others', () => {
    expect(labels('code', 'menlo', INSTALLED)).toEqual([
      [FONT_GROUP_LABELS.bundled, ['System monospace (stock)', 'Geist Mono', 'JetBrains Mono']],
      [FONT_GROUP_LABELS.installed, ['Avenir Next', 'Helvetica Neue', 'Menlo']],
    ])
  })

  test('a name that is neither bundled nor on the machine offers nothing', () => {
    expect(labels('interface', 'Berkeley Mono', INSTALLED)).toEqual([])
  })
})

describe('what a font field says under its list and below it', () => {
  test('an empty list says no installed font has the name once the machine’s fonts are listed, and how to name one before', () => {
    expect(noFontText(installedFonts(INSTALLED))).toBe('No font of that name here.')
    expect(noFontText(installedFonts([]))).toBe('No font of that name here.')
    expect(noFontText(installedFonts(undefined))).toBe('Not bundled. Type an installed font’s name.')
    expect(installedFonts(undefined).families).toEqual([])
  })

  test('a font only this machine has, or one that is missing, says what is drawn instead', () => {
    expect(fontSourceNote('interface', 'installed')).toContain('On this machine only')
    expect(fontSourceNote('interface', 'missing')).toBe('Not installed. Using the stock font.')
    expect(fontSourceNote('code', 'missing')).toBe('Not installed. Using the stock font.')
    expect(fontSourceNote('heading', 'missing')).toBe('Not installed. Using the interface font.')
  })

  test('a bundled or stock font says nothing', () => {
    for (const use of ['interface', 'code', 'heading'] as const) {
      expect(fontSourceNote(use, 'bundled')).toBeUndefined()
      expect(fontSourceNote(use, 'stock')).toBeUndefined()
    }
  })
})
