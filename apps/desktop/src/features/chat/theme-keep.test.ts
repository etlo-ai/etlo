import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, STOCK_THEME, type Theme } from '@etlo/theme'
import type { ThemesState } from '~shared/theme-choices'
import { keepPlan, keptPictures } from './theme-keep'

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const NIGHT: Theme = { ...CLAY, id: 'nightshade', name: 'Nightshade', light: undefined }

function kept(themes: Theme[], light?: string, dark?: string): ThemesState {
  return {
    themes,
    unreadable: [],
    choices: { appearance: 'system', light, dark, themeCss: true },
    imageStamps: {},
  }
}

describe('keeping a proposed theme', () => {
  test('saves a new theme as it is and picks it for each appearance it has a variant for', () => {
    const plan = keepPlan(clayAs({ id: 'paper', name: 'Paper' }), kept([], 'clay'))
    expect(plan).toEqual({
      save: clayAs({ id: 'paper', name: 'Paper' }),
      choices: { light: 'paper', dark: 'paper' },
    })
  })

  test('leaves the other appearance on the theme drawn in it, even where it followed this one', () => {
    const plan = keepPlan(NIGHT, kept([], undefined, 'clay'))
    expect(plan.choices).toEqual({ light: 'clay', dark: 'nightshade' })
  })

  test('saves a built-in theme the agent changed as a copy, named as one unless the agent named it', () => {
    const warmer = { ...STOCK_THEME, seeds: { ...STOCK_THEME.seeds, accent: '#d9772b' } }
    const plan = keepPlan(warmer, kept([]))
    expect(plan.save.id).toBe('etlo-copy')
    expect(plan.save.name).toBe('Etlo copy')
    expect(plan.save.seeds.accent).toBe('#d9772b')
    expect(plan.choices).toEqual({ light: 'etlo-copy', dark: 'etlo-copy' })

    expect(keepPlan({ ...warmer, name: 'Warm Etlo' }, kept([])).save.name).toBe('Warm Etlo')
  })

  test("saves over the person's own theme in use, under its id", () => {
    const mine = clayAs({ id: 'paper', name: 'Paper' })
    const warmer = { ...mine, seeds: { ...mine.seeds, accent: '#d9772b' } }
    const plan = keepPlan(warmer, kept([mine], 'paper'))
    expect(plan.save).toEqual(warmer)
  })

  test("never saves over the person's own theme that isn't in use: that is a copy", () => {
    const mine = clayAs({ id: 'paper', name: 'Paper' })
    const plan = keepPlan(mine, kept([mine], 'clay'))
    expect(plan.save.id).toBe('paper-copy')
  })

  test('gives a copy an id no theme or unreadable folder has', () => {
    const unreadable = [{ folder: 'etlo-copy-2', problems: [{ key: 'theme', message: 'theme: broken' }] }]
    const state = { ...kept([clayAs({ id: 'etlo-copy', name: 'Etlo copy' })]), unreadable }
    const plan = keepPlan(STOCK_THEME, state)
    expect(plan.save.id).toBe('etlo-copy-3')
    expect(plan.save.name).toBe('Etlo copy 3')
  })
})

function clayAs(changes: Pick<Theme, 'id' | 'name'>): Theme {
  return { ...CLAY, ...changes }
}

describe('a proposal for a theme with the person’s picture behind it', () => {
  const photo = { image: 'backdrop-dark.jpg', blur: 16, tint: 70 }
  const mine: Theme = { ...CLAY, id: 'paper', name: 'Paper', dark: { ...CLAY.dark!, backdrop: photo } }

  test('keeps the picture in a variant the agent left without a backdrop, when the theme is the one in use', () => {
    const warmer: Theme = { ...mine, seeds: { ...mine.seeds, accent: '#d9772b' }, dark: CLAY.dark }

    expect(keptPictures(warmer, kept([mine], 'paper')).dark?.backdrop).toEqual(photo)
    expect(
      keepPlan(keptPictures(warmer, kept([mine], 'paper')), kept([mine], 'paper')).save.dark?.backdrop,
    ).toEqual(photo)
  })

  test('keeps a built-in theme’s scene in the copy when the agent changed the theme in use and left its backdrop out', () => {
    const halftone = BUILT_IN_THEMES.find((theme) => theme.id === 'halftone')!
    const { backdrop: _backdrop, ...plainDark } = halftone.dark!
    const warmer: Theme = { ...halftone, seeds: { ...halftone.seeds, accent: '#e0703a' }, dark: plainDark }
    const state = kept([], 'halftone', 'halftone')

    const saved = keepPlan(keptPictures(warmer, state), state).save
    expect(saved.id).not.toBe('halftone')
    expect(saved.dark?.backdrop).toEqual(halftone.dark!.backdrop)
    expect(saved.seeds.accent).toBe('#e0703a')
  })

  test('keeps the scene of the person’s own theme in use, saved over it, when the agent left that backdrop out', () => {
    const scene = {
      scene: '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4" fill="#335"/></svg>',
      blur: 0,
      tint: 80,
    }
    const drawn: Theme = { ...CLAY, id: 'drawn', name: 'Drawn', dark: { ...CLAY.dark!, backdrop: scene } }
    const state = kept([drawn], 'drawn', 'drawn')
    const rounder: Theme = { ...drawn, radius: 16, dark: CLAY.dark }

    const plan = keepPlan(keptPictures(rounder, state), state)
    expect(plan.save.id).toBe('drawn')
    expect(plan.save.radius).toBe(16)
    expect(plan.save.dark?.backdrop).toEqual(scene)
  })

  test('takes the agent’s gradient where it proposed one, and adds no picture to a theme not in use', () => {
    const gradient = {
      gradient: {
        angle: 90,
        stops: [
          { color: '#000000', at: 0 },
          { color: '#ffffff', at: 100 },
        ],
      },
      blur: 0,
      tint: 80,
    }
    const dusk: Theme = { ...mine, dark: { ...CLAY.dark!, backdrop: gradient } }

    expect(keptPictures(dusk, kept([mine], 'paper')).dark?.backdrop).toEqual(gradient)
    expect(keptPictures({ ...mine, dark: CLAY.dark }, kept([mine], 'clay')).dark?.backdrop).toBeUndefined()
  })

  test('removes the kept picture when backdropChanges asks to remove it, and updates blur/tint when asked to adjust it', () => {
    const plain: Theme = { ...mine, dark: CLAY.dark }
    const state = kept([mine], 'paper')

    expect(keptPictures(plain, state, { dark: { kind: 'remove' } }).dark?.backdrop).toBeUndefined()
    expect(
      keptPictures(plain, state, { dark: { kind: 'adjust', blur: 4, tint: 85 } }).dark?.backdrop,
    ).toEqual({
      ...photo,
      blur: 4,
      tint: 85,
    })
  })
})
