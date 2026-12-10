import { expect, test } from 'bun:test'
import { createSeenStore } from '~/components/seen-store'

const fakeElement = {} as Element

test('starts unseen and flips to seen when the observed element intersects', () => {
  let fireIntersect: (() => void) | undefined
  let disconnects = 0
  const store = createSeenStore({
    observe: (_element, onIntersect) => {
      fireIntersect = onIntersect
      return () => {
        disconnects += 1
      }
    },
  })

  expect(store.getSnapshot()).toBe(false)
  const stop = store.observe(fakeElement)
  expect(store.getSnapshot()).toBe(false)
  expect(disconnects).toBe(0)

  fireIntersect?.()
  expect(store.getSnapshot()).toBe(true)
  expect(disconnects).toBe(1)

  stop?.()
  expect(disconnects).toBe(1)
})

test('disconnects on cleanup before intersection and does not re-observe once seen', () => {
  let observations = 0
  let disconnects = 0
  let fireIntersect: (() => void) | undefined
  const store = createSeenStore({
    observe: (_element, onIntersect) => {
      observations += 1
      fireIntersect = onIntersect
      return () => {
        disconnects += 1
      }
    },
  })

  expect(store.observe(null)).toBeUndefined()
  expect(observations).toBe(0)

  const cleanup = store.observe(fakeElement)
  cleanup?.()
  expect(disconnects).toBe(1)
  expect(store.getSnapshot()).toBe(false)

  store.observe(fakeElement)
  fireIntersect?.()
  expect(store.getSnapshot()).toBe(true)

  expect(store.observe(fakeElement)).toBeUndefined()
  expect(observations).toBe(2)
})

test('handles synchronous intersection during observe without leaking a listener', () => {
  let disconnects = 0
  const store = createSeenStore({
    observe: (_element, onIntersect) => {
      onIntersect()
      return () => {
        disconnects += 1
      }
    },
  })

  const cleanup = store.observe(fakeElement)
  expect(store.getSnapshot()).toBe(true)
  expect(cleanup).toBeUndefined()
  expect(disconnects).toBe(1)
})
