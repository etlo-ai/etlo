import { describe, expect, test } from 'bun:test'
import { BUILT_IN_THEMES, type Theme } from '@etlo/theme'
import {
  cardBusy,
  createThemeCardsStore,
  initialThemeCardSession,
  startThemeCardSession,
  themeCardSessionReducer,
  type ThemeCardSessionEffect,
} from '~/features/chat/theme-card-store'
import { createEffectStore } from '~/lib/effect-store'
import { reducerTester } from '~/lib/reducer-tester'
import type { PreviewedTheme } from '~shared/theme-choices'

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const NIGHT: Theme = { ...CLAY, id: 'nightshade', name: 'Nightshade' }

describe('theme cards module store', () => {
  test('notifies preview when preview theme changes and clears it on keep or undo', () => {
    const previews: (PreviewedTheme | undefined)[] = []
    const store = createThemeCardsStore((next) => previews.push(next))

    store.dispatch({ type: 'arrived-live', card: 'a', theme: NIGHT })
    store.dispatch({ type: 'arrived-live', card: 'a', theme: NIGHT })
    expect(previews).toEqual([{ theme: NIGHT, appearance: undefined }])

    store.dispatch({ type: 'undone', card: 'a', stayed: undefined })
    expect(previews).toEqual([{ theme: NIGHT, appearance: undefined }, undefined])

    store.dispatch({ type: 'applied', card: 'a', theme: CLAY })
    expect(previews.at(-1)).toEqual({ theme: CLAY, appearance: undefined })

    store.dispatch({
      type: 'kept',
      card: 'a',
      before: { light: 'clay', dark: undefined, receipt: 'r1' },
    })
    expect(previews.at(-1)).toBeUndefined()
  })
})

describe('theme card session reducer', () => {
  test('declares live arrival only when mounted while streaming with a proposed theme', () => {
    const liveEffects: ThemeCardSessionEffect[] = []
    const live = startThemeCardSession({ streaming: true, card: 'a', theme: NIGHT }, (effect) =>
      liveEffects.push(effect),
    )
    expect(live).toEqual(initialThemeCardSession)
    expect(liveEffects).toEqual([{ type: 'arrive-live', card: 'a', theme: NIGHT }])

    const storedEffects: ThemeCardSessionEffect[] = []
    startThemeCardSession({ streaming: false, card: 'a', theme: NIGHT }, (effect) =>
      storedEffects.push(effect),
    )
    startThemeCardSession({ streaming: true, card: 'a', theme: undefined }, (effect) =>
      storedEffects.push(effect),
    )
    expect(storedEffects).toEqual([])
  })

  test('tracks busy state across keep and undo actions and ignores concurrent presses', () => {
    const session = reducerTester(themeCardSessionReducer, initialThemeCardSession)
    expect(cardBusy(session.state())).toBe(false)

    session.send({ type: 'keep-pressed' })
    expect(cardBusy(session.state())).toBe(true)
    expect(session.effects()).toEqual([{ type: 'run-keep', call: 1 }])

    session.send({ type: 'undo-pressed' })
    expect(session.effects()).toEqual([{ type: 'run-keep', call: 1 }])

    session.send({ type: 'action-finished', call: 99 })
    expect(cardBusy(session.state())).toBe(true)

    session.send({ type: 'action-finished', call: 1 })
    expect(cardBusy(session.state())).toBe(false)

    session.send({ type: 'undo-pressed' })
    expect(cardBusy(session.state())).toBe(true)
    expect(session.effects()).toEqual([
      { type: 'run-keep', call: 1 },
      { type: 'run-undo', call: 2 },
    ])
  })

  test('runs live arrival on mount through createEffectStore', () => {
    const arrived: string[] = []
    const store = createEffectStore(themeCardSessionReducer, (exec) =>
      startThemeCardSession({ streaming: true, card: 'a', theme: NIGHT }, exec),
    )
    const unmount = store.mount(() => ({
      'arrive-live': (_state, { card }) => {
        arrived.push(card)
        return undefined
      },
      'run-keep': () => undefined,
      'run-undo': () => undefined,
    }))
    expect(arrived).toEqual(['a'])
    unmount()
  })
})
