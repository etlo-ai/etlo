import { describe, expect, test } from 'bun:test'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'
import { createWidgetPickStore } from '~/features/dashboard/widgets/widget-pick-store'

const samplePick: ChartPick = {
  x: { column: 'customer', value: 'Acme' },
  anchor: { x: 120, y: 240 },
}

test('starts idle, records a pick, holds closing state for exit animation, and returns to idle on finishClose', () => {
  const store = createWidgetPickStore()
  expect(store.getSnapshot()).toEqual({ kind: 'idle' })

  store.pick(samplePick)
  expect(store.getSnapshot()).toEqual({ kind: 'open', pick: samplePick })

  store.clear()
  expect(store.getSnapshot()).toEqual({ kind: 'closing', pick: samplePick })

  store.finishClose()
  expect(store.getSnapshot()).toEqual({ kind: 'idle' })
})

test('notifies listeners only when the pick state changes', () => {
  const store = createWidgetPickStore()
  let calls = 0
  const stop = store.subscribe(() => {
    calls++
  })

  store.clear()
  store.finishClose()
  expect(calls).toBe(0)

  store.pick(samplePick)
  store.pick(samplePick)
  expect(calls).toBe(1)

  store.clear()
  store.clear()
  expect(calls).toBe(2)

  store.finishClose()
  store.finishClose()
  expect(calls).toBe(3)

  stop()
  store.pick(samplePick)
  expect(calls).toBe(3)
})

describe('direct click modifier tracking', () => {
  test('prefers explicit pick.direct over captured click modifier', () => {
    const store = createWidgetPickStore()
    store.noteClickModifier(true)
    expect(store.consumeDirect({ ...samplePick, direct: false })).toBe(false)

    store.noteClickModifier(false)
    expect(store.consumeDirect({ ...samplePick, direct: true })).toBe(true)
  })

  test('falls back to captured click modifier and resets after consumption or microtask', async () => {
    const store = createWidgetPickStore()
    store.noteClickModifier(true)
    expect(store.consumeDirect(samplePick)).toBe(true)
    expect(store.consumeDirect(samplePick)).toBe(false)

    store.noteClickModifier(true)
    await Promise.resolve()
    expect(store.consumeDirect(samplePick)).toBe(false)
  })
})
