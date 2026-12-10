import { describe, expect, test } from 'bun:test'
import { PALETTES, STOCK_THEME, cssVariables, resolveTheme, type PaletteId, type Theme } from './index'
import {
  EXTRA_SERIES_CHROMA,
  EXTRA_SERIES_HUES,
  cardSurfaceOf,
  extraSeriesLightnessForCard,
  paletteColorsForCard,
} from './palettes'

const paletteColors = (palette: PaletteId, card: string) => paletteColorsForCard(palette, cardSurfaceOf(card))
const extraSeriesLightness = (card: string) => extraSeriesLightnessForCard(cardSurfaceOf(card))
import {
  hexChannels,
  linearSrgbFromOklch,
  linearToSrgbChannel,
  oklabDistance,
  oklabOf,
  oklchHueDegrees,
  wcagContrastRatio,
} from './testing/published-formulas'

const STOCK_CARD_LIGHT = 'oklch(1 0 0)'
const STOCK_CARD_DARK = 'oklch(0.205 0 0)'
const STOCK_CARD_LIGHT_HEX = '#ffffff'
const STOCK_CARD_DARK_HEX = '#171717'

const IDS = Object.keys(PALETTES) as PaletteId[]

describe('on the stock cards', () => {
  test('a palette is drawn in exactly the colors written for it', () => {
    expect(paletteColors('ocean', STOCK_CARD_LIGHT)).toEqual([
      '#045c72',
      '#02768b',
      '#0590a2',
      '#39aab6',
      '#62c1c6',
    ])
    expect(paletteColors('ocean', STOCK_CARD_DARK)).toEqual([
      '#72dee4',
      '#3fbfcc',
      '#059eb1',
      '#097f95',
      '#03657d',
    ])
    expect(paletteColors('sunset', STOCK_CARD_LIGHT)).toEqual([
      '#eb5117',
      '#ad248c',
      '#cc8603',
      '#6e3ead',
      '#c20048',
    ])
    expect(paletteColors('forest', STOCK_CARD_DARK)).toEqual([
      '#a1e077',
      '#75c568',
      '#44aa5a',
      '#1f8d54',
      '#027048',
    ])
    expect(paletteColors('mono', STOCK_CARD_LIGHT)).toEqual([
      '#2e2e2e',
      '#4d4d4d',
      '#6f6f6f',
      '#8f8f8f',
      '#b1b1b1',
    ])
    expect(paletteColors('neon', STOCK_CARD_DARK)).toEqual([
      '#e04ad8',
      '#59ac01',
      '#08a6ba',
      '#df7407',
      '#a083ff',
    ])
  })

  test('no palette has a color that is moved', () => {
    for (const id of IDS) {
      expect(paletteColors(id, STOCK_CARD_LIGHT)).toEqual([...PALETTES[id].light])
      expect(paletteColors(id, STOCK_CARD_DARK)).toEqual([...PALETTES[id].dark])
    }
  })
})

const VALIDATOR_RAMP_STEP_LIGHTNESS = 0.06
const EIGHT_BIT_LIGHTNESS_SLACK = 0.005

const CATEGORICAL = IDS.filter((id) => !PALETTES[id].tonal)
const TONAL = IDS.filter((id) => PALETTES[id].tonal)

function contrast(one: string, other: string) {
  return wcagContrastRatio(hexChannels(one), hexChannels(other))
}

function oklch(hex: string) {
  const lab = oklabOf(hexChannels(hex))
  return { l: lab.l, h: oklchHueDegrees(lab) }
}

function apart(one: string, other: string) {
  return oklabDistance(oklabOf(hexChannels(one)), oklabOf(hexChannels(other)))
}

function sideBySide(colors: string[]) {
  return colors.map((color, index) => [color, colors[(index + 1) % colors.length]!] as const)
}

function hueApart(one: number, other: number) {
  const turn = Math.abs(one - other) % 360
  return Math.min(turn, 360 - turn)
}

const STEPS = ['00', '80', 'ff']
const CARDS = [
  ...STEPS.flatMap((r) => STEPS.flatMap((g) => STEPS.map((b) => `#${r}${g}${b}`))),
  '#336699',
  '#cc9966',
  '#44aa88',
  '#dd5577',
]

describe('on any card', () => {
  test('every categorical palette reaches 3:1 and keeps side-by-side series distinct', () => {
    const short: string[] = []
    const tooClose: string[] = []
    for (const id of CATEGORICAL) {
      for (const card of [STOCK_CARD_LIGHT_HEX, STOCK_CARD_DARK_HEX, ...CARDS]) {
        const colors = paletteColors(id, card)
        for (const color of colors) {
          if (contrast(color, card) < 3) {
            short.push(`${id} ${color} on ${card}: ${contrast(color, card).toFixed(2)}`)
          }
        }
        for (const [one, other] of sideBySide(colors)) {
          if (apart(one, other) < 0.15) {
            tooClose.push(`${id} on ${card}: ${one} ${other} ${apart(one, other).toFixed(3)}`)
          }
        }
      }
    }
    expect(short).toEqual([])
    expect(tooClose).toEqual([])
  })

  test('every tonal palette reaches 3:1/2:1 and steps down monotonically in lightness', () => {
    const short: string[] = []
    const broken: string[] = []
    for (const id of TONAL) {
      for (const card of CARDS) {
        const colors = paletteColors(id, card)
        colors.forEach((color, index) => {
          if (contrast(color, card) < (index === 0 ? 3 : 2)) {
            short.push(`${id} ${color} on ${card}: ${contrast(color, card).toFixed(2)}`)
          }
          if (index === 0) return
          const before = colors[index - 1]!
          const fainter = contrast(color, card) < contrast(before, card)
          const apartStep =
            Math.abs(oklch(color).l - oklch(before).l) >=
            VALIDATOR_RAMP_STEP_LIGHTNESS - EIGHT_BIT_LIGHTNESS_SLACK
          if (!fainter || !apartStep) broken.push(`${id} on ${card}: ${before} then ${color}`)
        })
      }
    }
    expect(short).toEqual([])
    expect(broken).toEqual([])
  })

  test('ocean is still ocean, and sunset still sunset, on a pink card', () => {
    const pink = '#ffb3d1'
    for (const id of ['ocean', 'sunset'] as const) {
      const drawn = paletteColors(id, pink)
      expect(drawn).not.toEqual([...PALETTES[id].light])
      drawn.forEach((color, index) => {
        expect(hueApart(oklch(color).h, oklch(PALETTES[id].light[index]!).h)).toBeLessThan(6)
      })
    }
  })
})

function drawnOklch(l: number, c: number, h: number) {
  const encoded = linearSrgbFromOklch(l, c, h).map((value) =>
    linearToSrgbChannel(Math.min(1, Math.max(0, value))),
  )
  return `#${encoded.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`
}

describe('series past the fifth, in the chroma and the hues the app draws them from', () => {
  test('on the stock cards are drawn at the lightness they always were', () => {
    expect(extraSeriesLightness(STOCK_CARD_LIGHT)).toBe(0.6)
    expect(extraSeriesLightness(STOCK_CARD_DARK)).toBe(0.68)
  })

  test('reach 3 to 1 on any card, whatever their hue', () => {
    const short = CARDS.flatMap((card) => {
      const lightness = extraSeriesLightness(card)
      return EXTRA_SERIES_HUES.map((hue) => drawnOklch(lightness, EXTRA_SERIES_CHROMA, hue))
        .filter((color) => contrast(color, card) < 3)
        .map((color) => `${color} on ${card} at ${lightness}: ${contrast(color, card).toFixed(2)}`)
    })
    expect(short).toEqual([])
  })

  test('in a resolved theme are set as CSS variables fitted to the card', () => {
    const withCard = (card: string): Theme => {
      const stock = STOCK_THEME.light!
      return { ...STOCK_THEME, id: 'test', light: { ...stock, colors: { ...stock.colors, card } } }
    }
    const pinkVars = cssVariables(resolveTheme(withCard('#ffb3d1'), 'light'))
    const ocean = [1, 2, 3, 4, 5].map((n) => pinkVars[`--palette-ocean-${n}`])
    expect(ocean).toEqual(paletteColors('ocean', '#ffb3d1'))
    expect(ocean).not.toEqual([...PALETTES.ocean.light])

    const light = cssVariables(resolveTheme(STOCK_THEME, 'light'))
    const dark = cssVariables(resolveTheme(STOCK_THEME, 'dark'))
    expect(light['--palette-ocean-1']).toBe('#045c72')
    expect(light['--palette-neon-5']).toBe('#783ff5')
    expect(dark['--palette-mono-5']).toBe('#585858')
    expect(light['--chart-extra-l']).toBe('0.6')
    expect(dark['--chart-extra-l']).toBe('0.68')

    const green = cssVariables(resolveTheme(withCard('#006633'), 'light'))
    expect(green['--chart-extra-l']).toBe(String(extraSeriesLightness('#006633')))
    expect(green['--chart-extra-l']).not.toBe('0.68')
  })
})
