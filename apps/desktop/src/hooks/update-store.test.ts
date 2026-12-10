import { expect, test } from 'bun:test'
import { createUpdateStore } from '~/hooks/update-store'
import type { UpdateState } from '~/lib/desktop'

function fakeUpdater(current: UpdateState = { status: 'idle' }) {
  const listeners = new Set<(state: UpdateState) => void>()
  return {
    listeners,
    publish(state: UpdateState) {
      for (const listener of listeners) listener(state)
    },
    getUpdate: () => Promise.resolve(current),
    onUpdate(listener: (state: UpdateState) => void) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
  }
}

const downloading: UpdateState = { status: 'downloading', version: '1.2.0', percent: 40 }
const ready: UpdateState = { status: 'ready', version: '1.2.0' }

test('the web build has no updater, and the state stays idle', () => {
  const store = createUpdateStore(undefined)
  const stop = store.subscribe(() => {})
  expect(store.read()).toEqual({ status: 'idle' })
  stop()
})

test('the first listener asks the main process, and its answer is the state', async () => {
  const store = createUpdateStore(fakeUpdater(ready))
  let heard = 0
  const stop = store.subscribe(() => heard++)
  expect(store.read()).toEqual({ status: 'idle' })

  await Promise.resolve()
  expect(store.read()).toEqual(ready)
  expect(heard).toBe(1)
  stop()
})

test('a listener hears each state the main process publishes', async () => {
  const updater = fakeUpdater()
  const store = createUpdateStore(updater)
  const states: UpdateState[] = []
  const stop = store.subscribe(() => states.push(store.read()))
  await Promise.resolve()

  updater.publish(downloading)
  updater.publish(ready)
  expect(states.slice(1)).toEqual([downloading, ready])
  stop()
})

test('listeners share one subscription to the main process, given up when the last of them leaves', () => {
  const updater = fakeUpdater()
  const store = createUpdateStore(updater)
  const stopFirst = store.subscribe(() => {})
  const stopSecond = store.subscribe(() => {})
  expect(updater.listeners.size).toBe(1)
  stopFirst()
  expect(updater.listeners.size).toBe(1)
  stopSecond()
  expect(updater.listeners.size).toBe(0)
})

test('a listener that comes after the others left asks again, so it reads what it missed', async () => {
  let current: UpdateState = { status: 'idle' }
  const updater = { ...fakeUpdater(), getUpdate: () => Promise.resolve(current) }
  const store = createUpdateStore(updater)
  store.subscribe(() => {})()

  current = ready
  const stop = store.subscribe(() => {})
  await Promise.resolve()
  expect(store.read()).toEqual(ready)
  stop()
})

test('a main process that fails to answer leaves the state as it was', async () => {
  const updater = { ...fakeUpdater(), getUpdate: () => Promise.reject(new Error('no answer')) }
  const store = createUpdateStore(updater)
  const stop = store.subscribe(() => {})
  await Promise.resolve()
  expect(store.read()).toEqual({ status: 'idle' })
  stop()
})
