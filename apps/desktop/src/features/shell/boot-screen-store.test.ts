import { expect, test } from 'bun:test'
import { createBootScreenStore } from '~/features/shell/boot-screen-store'

function fakeBootEnvironment() {
  let domDone = false
  const frames = new Map<number, () => void>()
  let nextId = 1

  const store = createBootScreenStore({
    scheduleFrame: (callback) => {
      const id = nextId++
      frames.set(id, callback)
      return () => void frames.delete(id)
    },
    setDomDone: (done) => {
      domDone = done
    },
  })

  function flushFrames() {
    const queued = [...frames.entries()]
    frames.clear()
    for (const [, callback] of queued) callback()
  }

  return {
    store,
    get domDone() {
      return domDone
    },
    get pendingFrames() {
      return frames.size
    },
    flushFrames,
  }
}

test('handOff dismisses on the next frame with no artificial minimum delay when nothing holds it', () => {
  const env = fakeBootEnvironment()
  expect(env.store.getSnapshot()).toBe(false)

  env.store.handOff()
  expect(env.pendingFrames).toBe(1)

  env.flushFrames()
  expect(env.store.getSnapshot()).toBe(true)
  expect(env.domDone).toBe(true)
})

test('stays visible while any LoadingScreen holds it and hands off between screens without flickering', () => {
  const env = fakeBootEnvironment()

  env.store.hold()
  env.store.handOff()
  env.flushFrames()
  expect(env.store.getSnapshot()).toBe(false)

  env.store.release()
  env.store.hold()
  env.flushFrames()
  expect(env.store.getSnapshot()).toBe(false)

  env.store.release()
  env.flushFrames()
  expect(env.store.getSnapshot()).toBe(true)
  expect(env.domDone).toBe(true)
})

test('a later hold brings the boot screen back and cancels any pending dismissal', () => {
  const env = fakeBootEnvironment()

  env.store.handOff()
  expect(env.pendingFrames).toBe(1)

  env.store.hold()
  expect(env.pendingFrames).toBe(0)
  expect(env.store.getSnapshot()).toBe(false)

  env.store.release()
  env.flushFrames()
  expect(env.store.getSnapshot()).toBe(true)
  expect(env.domDone).toBe(true)

  env.store.hold()
  expect(env.store.getSnapshot()).toBe(false)
  expect(env.domDone).toBe(false)
})
