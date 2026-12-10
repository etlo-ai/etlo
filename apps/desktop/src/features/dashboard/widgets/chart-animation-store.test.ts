import { expect, test } from 'bun:test'
import {
  appDrawnInRows,
  drawnInRows,
  resizingStore,
  watchResizingWidth,
} from '~/features/dashboard/widgets/chart-animation-store'
import { createMeasuredWidthStore } from '~/features/dashboard/dashboard-document-store'

test('resizingStore starts false, notifies only on transitions, and honors unsubscribe', () => {
  const store = resizingStore()
  let calls = 0
  const stop = store.subscribe(() => {
    calls++
  })

  expect(store.resizing()).toBe(false)
  store.set(false)
  expect(calls).toBe(0)

  store.set(true)
  store.set(true)
  expect(store.resizing()).toBe(true)
  expect(calls).toBe(1)

  store.set(false)
  expect(store.resizing()).toBe(false)
  expect(calls).toBe(2)

  stop()
  store.set(true)
  expect(calls).toBe(2)
})

test('drawnInRows remembers row objects by identity and isolates separate instances', () => {
  const memory = drawnInRows()
  const rows = { rows: [1, 2] }
  expect(memory.has(rows)).toBe(false)

  memory.remember(rows)
  expect(memory.has(rows)).toBe(true)
  expect(memory.has({ rows: [1, 2] })).toBe(false)
  expect(drawnInRows().has(rows)).toBe(false)
})

test('appDrawnInRows is a module-level store that retains remembered rows across readers', () => {
  const rows = { rows: ['module-scope'] }
  expect(appDrawnInRows.has(rows)).toBe(false)
  appDrawnInRows.remember(rows)
  expect(appDrawnInRows.has(rows)).toBe(true)
})

test('watchResizingWidth ignores first measurement, pulses resizing on subsequent width changes, and cancels on cleanup', () => {
  const resizing = resizingStore()
  const widthStore = createMeasuredWidthStore()
  let restCallback: (() => void) | undefined
  let cancelled = 0

  const stop = watchResizingWidth(resizing, widthStore, 200, (cb) => {
    restCallback = cb
    return () => {
      cancelled += 1
      restCallback = undefined
    }
  })

  widthStore.measure(1000)
  expect(resizing.resizing()).toBe(false)

  widthStore.measure(960)
  expect(resizing.resizing()).toBe(true)

  widthStore.measure(920)
  expect(cancelled).toBe(1)
  expect(resizing.resizing()).toBe(true)

  restCallback?.()
  expect(resizing.resizing()).toBe(false)

  widthStore.measure(880)
  expect(resizing.resizing()).toBe(true)
  stop()
  expect(cancelled).toBe(2)
})
