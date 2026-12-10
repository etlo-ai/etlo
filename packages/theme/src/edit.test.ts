import { describe, expect, test } from 'bun:test'
import { CLAY_THEME } from './built-in/clay'
import { colorParts, colorText, resolveTheme, withVariant, type Theme } from './index'

describe('a color in the picker', () => {
  test('a typed hex color gives its lightness, chroma and hue', () => {
    const parts = colorParts('#ffffff')!
    expect(parts.l).toBeCloseTo(1, 3)
    expect(parts.c).toBeCloseTo(0, 3)
    const red = colorParts('#ff0000')!
    expect(red.l).toBeCloseTo(0.628, 3)
    expect(red.c).toBeCloseTo(0.258, 3)
    expect(red.h).toBeCloseTo(29.2, 1)
  })

  test('a typed oklch() gives the numbers written', () => {
    expect(colorParts('oklch(0.62 0.19 250)')).toEqual({ l: 0.62, c: 0.19, h: 250 })
    expect(colorParts('oklch(62% 0.19 250)')).toEqual({ l: 0.62, c: 0.19, h: 250 })
  })

  test('text that is no color, or not an opaque one, gives nothing', () => {
    expect(colorParts('red')).toBeUndefined()
    expect(colorParts('#12345')).toBeUndefined()
    expect(colorParts('#ff000080')).toBeUndefined()
    expect(colorParts('oklch(0.6 0.1 20 / 0.5)')).toBeUndefined()
  })

  test('a picked color is written as oklch(), rounded to what can be told apart', () => {
    expect(colorText({ l: 0.623_456, c: 0.123_456, h: 250.123_4 })).toBe('oklch(0.623 0.123 250.1)')
  })

  test('a picked color the screen can not show is written with the chroma it can', () => {
    const text = colorText({ l: 0.9, c: 0.37, h: 264 })
    const written = colorParts(text)!
    expect(written.l).toBe(0.9)
    expect(written.h).toBe(264)
    expect(written.c).toBeLessThan(0.1)
    expect(written.c).toBeGreaterThan(0.03)
  })

  test('a color a role may draw translucent keeps its opacity, where the picker is told it may', () => {
    expect(colorParts('oklch(1 0 0 / 10%)', { translucent: true })).toEqual({ l: 1, c: 0, h: 0, alpha: 0.1 })
    expect(colorParts('#00000080', { translucent: true })?.alpha).toBeCloseTo(0.502, 3)
    expect(colorParts('#336699', { translucent: true })).toEqual(colorParts('#336699'))
    expect(colorText({ l: 0.5, c: 0.1, h: 20, alpha: 0.081_2 })).toBe('oklch(0.5 0.1 20 / 0.081)')
    expect(colorText({ l: 0.5, c: 0.1, h: 20, alpha: 1 })).toBe('oklch(0.5 0.1 20)')
  })

  test('what is written reads back as the same parts', () => {
    const parts = { l: 0.512, c: 0.081, h: 33.5 }
    expect(colorParts(colorText(parts))).toEqual(parts)
  })
})

describe('adding the variant a theme lacks', () => {
  const lightOnly: Theme = { ...CLAY_THEME, dark: undefined }

  test('gives a dark variant with a dark page in the light page’s hue', () => {
    const theme = withVariant(lightOnly, 'dark')
    const page = colorParts(theme.dark!.seeds.background)!
    const light = colorParts(lightOnly.light!.seeds.background)!
    expect(page.l).toBeLessThan(0.3)
    expect(page.h).toBeCloseTo(light.h, 0)
    expect(theme.dark!.colors).toEqual({})
    expect(theme.light).toBe(lightOnly.light)
  })

  test('gives a light variant with a light page', () => {
    const darkOnly: Theme = { ...CLAY_THEME, light: undefined }
    const page = colorParts(withVariant(darkOnly, 'light').light!.seeds.background)!
    expect(page.l).toBeGreaterThan(0.9)
  })

  test('the added variant draws dark text on light and light text on dark', () => {
    const both = withVariant(lightOnly, 'dark')
    const text = colorParts(resolveTheme(both, 'dark').colors.foreground)!
    expect(text.l).toBeGreaterThan(0.8)
  })

  test('a variant the theme has is left as it is', () => {
    expect(withVariant(CLAY_THEME, 'dark')).toBe(CLAY_THEME)
  })
})
