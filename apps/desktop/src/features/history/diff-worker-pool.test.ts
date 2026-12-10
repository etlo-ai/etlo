import { describe, expect, test } from 'bun:test'
import { createDiffHighlighterStore } from '~/features/history/diff-worker-pool'

function deferred<Value>() {
  let resolve!: (value: Value) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<Value>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('createDiffHighlighterStore', () => {
  test('starts false when unloaded, deduplicates warm calls, and flips true once loaded', async () => {
    let calls = 0
    const pending = deferred<void>()
    const store = createDiffHighlighterStore(
      () => {
        calls += 1
        return pending.promise
      },
      () => false,
    )

    expect(store.getSnapshot()).toBe(false)
    const first = store.warm()
    const second = store.warm()
    expect(calls).toBe(1)
    expect(store.getSnapshot()).toBe(false)

    pending.resolve()
    await Promise.all([first, second])
    expect(store.getSnapshot()).toBe(true)

    await store.warm()
    expect(calls).toBe(1)
  })

  test('settles to true if highlighter warmup rejects so diffs still mount', async () => {
    const store = createDiffHighlighterStore(
      () => Promise.reject(new Error('load failed')),
      () => false,
    )

    expect(store.getSnapshot()).toBe(false)
    await store.warm()
    expect(store.getSnapshot()).toBe(true)
  })
})
