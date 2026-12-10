import { describe, expect, test } from 'bun:test'
import { createTypedTextStore, textShown } from '~/features/dashboard-editor/settings/typed-text-store'

describe('typed text store', () => {
  test('shows the committed value text before anything is typed', () => {
    const store = createTypedTextStore()
    expect(textShown(store.getSnapshot(), '5', '5')).toBe('5')
  })

  test('keeps a half-written value while the committed value underneath stays the same', () => {
    const store = createTypedTextStore()
    for (const text of ['-', '1e', 'abc']) {
      store.type(text, undefined, '5')
      expect(textShown(store.getSnapshot(), '5', '5')).toBe(text)
    }
  })

  test('keeps extra formatting (1.) once the committed value matches what it reads as', () => {
    const store = createTypedTextStore()
    store.type('1.', '1', '5')
    expect(textShown(store.getSnapshot(), '1', '1')).toBe('1.')
  })

  test('falls back to the new committed value text when the value underneath changes (e.g. undo)', () => {
    const store = createTypedTextStore()
    store.type('1.', '1', '5')
    expect(textShown(store.getSnapshot(), '5', '5')).toBe('5')

    store.type('-', undefined, '5')
    expect(textShown(store.getSnapshot(), '3', '3')).toBe('3')
  })

  test('keeps typed list text while the parsed default matches, and drops it when another default arrives', () => {
    const store = createTypedTextStore()
    const ab = JSON.stringify(['a', 'b'])
    const c = JSON.stringify(['c'])
    store.type('a,b ', ab, 'null')
    expect(textShown(store.getSnapshot(), ab, 'a, b')).toBe('a,b ')
    expect(textShown(store.getSnapshot(), c, 'c')).toBe('c')
  })

  test('clear reverts to the committed value text and notifies listeners', () => {
    const store = createTypedTextStore()
    let calls = 0
    const stop = store.subscribe(() => {
      calls += 1
    })
    store.type('10.', '10', '5')
    expect(textShown(store.getSnapshot(), '10', '10')).toBe('10.')
    store.clear()
    expect(store.getSnapshot()).toBeUndefined()
    expect(textShown(store.getSnapshot(), '10', '10')).toBe('10')
    expect(calls).toBe(2)
    stop()
  })
})
