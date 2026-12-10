import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, type Theme } from '@etlo/theme'
import type { ThemeOffer } from '~/lib/engine'
import {
  NO_THEME_CARDS,
  themeCardCss,
  themeCardView,
  themeCardsReducer,
  type ThemeCardEvent,
  type ThemeCardsState,
} from './theme-card-reducer'

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const NIGHT: Theme = { ...CLAY, id: 'nightshade', name: 'Nightshade' }
const proposed = (theme: Theme): ThemeOffer => ({ proposed: true, theme, adjusted: {} })

function after(...events: ThemeCardEvent[]): ThemeCardsState {
  return events.reduce(themeCardsReducer, NO_THEME_CARDS)
}

const KEEPS = { keeps: true }

const before = { light: 'clay', dark: undefined, receipt: 'a-receipt' }

describe("a theme card's state", () => {
  test('a proposal that arrives in the live turn is drawn as a preview, with Keep and Undo', () => {
    const state = after({ type: 'arrived-live', card: 'a', theme: NIGHT })
    expect(state.preview).toEqual({ card: 'a', theme: NIGHT })
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({
      state: 'previewing',
      actions: ['keep', 'undo'],
    })
  })

  test('an older card, read from a stored thread, offers Apply and is never drawn by itself', () => {
    const state = after()
    expect(state.preview).toBeUndefined()
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({ state: 'older', actions: ['apply'] })
  })

  test('Undo on a preview stops drawing it and leaves Apply', () => {
    const state = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'undone', card: 'a', stayed: undefined },
    )
    expect(state.preview).toBeUndefined()
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({
      state: 'undone',
      actions: ['apply'],
      note: undefined,
    })
  })

  test('Keep stops the preview, since the theme is now drawn as picked, and its Undo stays', () => {
    const state = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'kept', card: 'a', before },
    )
    expect(state.preview).toBeUndefined()
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({ state: 'kept', actions: ['undo'] })
    expect(state.decisions.a).toEqual({ kind: 'kept', before })
  })

  test('only the card kept last can be undone, since an earlier Undo would put back stale choices', () => {
    const state = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'kept', card: 'a', before },
      { type: 'arrived-live', card: 'b', theme: CLAY },
      { type: 'kept', card: 'b', before },
    )
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({ state: 'kept', actions: [] })
    expect(themeCardView(state, 'b', proposed(CLAY), KEEPS)).toEqual({ state: 'kept', actions: ['undo'] })
  })

  test('undoing a Keep leaves Apply', () => {
    const state = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'kept', card: 'a', before },
      { type: 'undone', card: 'a', stayed: undefined },
    )
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({
      state: 'undone',
      actions: ['apply'],
      note: undefined,
    })
  })

  test('undoing a Keep whose theme has changed since says that Undo left it, until Apply', () => {
    const state = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'kept', card: 'a', before },
      { type: 'undone', card: 'a', stayed: 'Nightshade' },
    )
    expect(themeCardView(state, 'a', proposed(NIGHT), KEEPS)).toEqual({
      state: 'undone',
      actions: ['apply'],
      note: 'Nightshade has changed since Keep, so Undo left it as it is.',
    })

    const applied = themeCardsReducer(state, { type: 'applied', card: 'a', theme: NIGHT })
    expect(themeCardView(applied, 'a', proposed(NIGHT), KEEPS)).toEqual({
      state: 'previewing',
      actions: ['keep', 'undo'],
    })
  })

  test('Apply on an older card previews it, and a later proposal takes the preview from an earlier one', () => {
    const applied = after({ type: 'applied', card: 'a', theme: NIGHT })
    expect(themeCardView(applied, 'a', proposed(NIGHT), KEEPS).state).toBe('previewing')

    const later = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'arrived-live', card: 'b', theme: CLAY },
    )
    expect(later.preview?.card).toBe('b')
    expect(themeCardView(later, 'a', proposed(NIGHT), KEEPS)).toEqual({ state: 'older', actions: ['apply'] })
  })

  test('a proposal that arrives again, as its card is drawn again, changes nothing', () => {
    const undone = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'undone', card: 'a', stayed: undefined },
    )
    expect(themeReplay(undone)).toEqual(undone)
    const setAside = after(
      { type: 'arrived-live', card: 'a', theme: NIGHT },
      { type: 'arrived-live', card: 'b', theme: CLAY },
    )
    expect(themeReplay(setAside).preview?.card).toBe('b')

    function themeReplay(state: ThemeCardsState) {
      return themeCardsReducer(state, { type: 'arrived-live', card: 'a', theme: NIGHT })
    }
  })

  test("in a page that can't keep themes, such as a browser tab, a card offers nothing", () => {
    expect(themeCardView(after(), 'a', proposed(NIGHT), { keeps: false })).toEqual({
      state: 'older',
      actions: [],
    })
  })

  test('a refused proposal is never drawn: its card lists what was wrong, with no action', () => {
    const refused: ThemeOffer = {
      proposed: false,
      problems: [{ key: 'seeds.accent', message: "seeds.accent: is missing. A theme's seeds must hold it." }],
    }
    expect(themeCardView(after(), 'a', refused, KEEPS)).toEqual({
      state: 'refused',
      problems: ["seeds.accent: is missing. A theme's seeds must hold it."],
    })
  })
})

describe("a theme card's CSS", () => {
  test('a proposal that carries CSS says so, and shows the CSS to read before Keep', () => {
    const css = '[data-slot="widget-title"] { text-transform: uppercase }'
    const shown = themeCardCss({ ...NIGHT, css })
    expect(shown?.text).toBe(css)
    expect(shown?.note).toBe('Includes CSS. Read it before you keep it.')
  })

  test('a proposal with no CSS, or only blank CSS, shows none', () => {
    expect(themeCardCss(NIGHT)).toBeUndefined()
    expect(themeCardCss({ ...NIGHT, css: ' \n ' })).toBeUndefined()
  })
})
