import { expect, test } from 'bun:test'
import {
  clampFloatingHeight,
  clampFloatingWidth,
  createFloatingChatSizeStore,
  DEFAULT_FLOATING_HEIGHT,
  DEFAULT_FLOATING_WIDTH,
  MAX_FLOATING_HEIGHT,
  MAX_FLOATING_WIDTH,
  MIN_FLOATING_HEIGHT,
  MIN_FLOATING_WIDTH,
  parseSavedFloatingSize,
} from '~/features/chat/floating-chat-size-store'

test('clamps floating chat dimensions independently to min, max, and viewport bounds', () => {
  expect(clampFloatingWidth(200, 1600)).toBe(MIN_FLOATING_WIDTH)
  expect(clampFloatingWidth(900, 1600)).toBe(MAX_FLOATING_WIDTH)
  expect(clampFloatingWidth(600, 800)).toBe(520)

  expect(clampFloatingHeight(200, 1000)).toBe(MIN_FLOATING_HEIGHT)
  expect(clampFloatingHeight(950, 1000)).toBe(MAX_FLOATING_HEIGHT)
  expect(clampFloatingHeight(700, 620)).toBe(536)
})

test('parses saved floating sizes and falls back to defaults on invalid storage values', () => {
  expect(parseSavedFloatingSize(null)).toEqual({
    width: DEFAULT_FLOATING_WIDTH,
    height: DEFAULT_FLOATING_HEIGHT,
  })
  expect(parseSavedFloatingSize('bad')).toEqual({
    width: DEFAULT_FLOATING_WIDTH,
    height: DEFAULT_FLOATING_HEIGHT,
  })
  expect(parseSavedFloatingSize('520x640')).toEqual({ width: 520, height: 640 })
  expect(parseSavedFloatingSize('999x100')).toEqual({
    width: MAX_FLOATING_WIDTH,
    height: MIN_FLOATING_HEIGHT,
  })
})

test('dragging one axis never clamps or overwrites the untouched axis', () => {
  let saved: string | null = '600x580'
  const store = createFloatingChatSizeStore({
    readSaved: () => saved,
    writeSaved: (value) => {
      saved = value
    },
    readViewport: () => ({ width: 800, height: 600 }),
  })

  store.start('bottom', 400, 600)
  store.move(400, 680)
  expect(store.getSnapshot().width).toBe(600)
  expect(store.getSnapshot().height).toBe(516)
  store.end()
  expect(saved).toBe('600x516')

  store.start('left', 400, 300)
  store.move(480, 300)
  expect(store.getSnapshot().height).toBe(516)
  expect(store.getSnapshot().width).toBe(520)
  store.cancel()
  expect(store.getSnapshot()).toEqual({ width: 600, height: 516, drag: undefined })
  expect(saved).toBe('600x516')

  store.reset()
  expect(store.getSnapshot()).toEqual({
    width: DEFAULT_FLOATING_WIDTH,
    height: DEFAULT_FLOATING_HEIGHT,
    drag: undefined,
  })
  expect(saved).toBe(`${DEFAULT_FLOATING_WIDTH}x${DEFAULT_FLOATING_HEIGHT}`)
})
