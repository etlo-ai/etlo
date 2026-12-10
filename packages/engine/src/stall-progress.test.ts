import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import {
  behaviour,
  hangReached,
  limits,
  moveClock,
  open,
  serveApi,
  STALLED,
  watchdogChecks,
} from './stall-fixtures.ts'
import { cleanup, owner } from './testing/harness.ts'

afterEach(cleanup)

const startedAt = Date.parse('2026-01-01T00:00:00Z')

beforeEach(() => setSystemTime(startedAt))
afterEach(() => setSystemTime())

async function stillRunningAShortOfTheWindow(syncing: Promise<unknown>, windowEndsAt: number) {
  let ended = false
  void syncing.finally(() => (ended = true))
  await watchdogChecks()
  setSystemTime(windowEndsAt - 1)
  await watchdogChecks()
  expect(ended).toBe(false)
  setSystemTime(windowEndsAt)
  return performance.now()
}

describe('the stall watchdog', () => {
  test('never stops a sync that keeps making progress', async () => {
    const engine = await open({ stallAfterMs: 80 })
    Object.assign(behaviour, { pages: 8, pageTakesMs: 15 })
    expect(await engine.sync(owner, 'slow')).toMatchObject({ status: 'succeeded', records: 80 })
    expect(Date.now() - startedAt).toBeGreaterThan(80)
  })

  test('counts a page that kept no records as progress: a long read past the cursor is moving', async () => {
    const engine = await open()
    Object.assign(behaviour, { pages: 6, pageTakesMs: 38, empty: true })
    expect(await engine.sync(owner, 'slow')).toMatchObject({ status: 'succeeded', records: 0 })
    expect(Date.now() - startedAt).toBeGreaterThan(limits.stallAfterMs * 2)
  })

  test('ends a declared wait at the next progress, so a hang after it stalls a window later', async () => {
    const engine = await open()
    Object.assign(behaviour, { pages: 3, hangAt: 1, declaredWaitMs: 5000 })
    const syncing = engine.sync(owner, 'slow')
    await hangReached.promise
    const windowPassed = await stillRunningAShortOfTheWindow(syncing, startedAt + limits.stallAfterMs)
    expect(await syncing).toMatchObject({
      status: 'failed',
      error: `events failed: ${STALLED}`,
      records: 10,
    })
    expect(performance.now() - windowPassed).toBeLessThan(1000)
  })

  test('does not count retries as progress', async () => {
    const engine = await open()
    const firstRequest = Promise.withResolvers<void>()
    let requests = 0
    behaviour.requestUrl = serveApi(() => {
      requests++
      firstRequest.resolve()
      return new Response('unavailable', { status: 503 })
    })
    const syncing = engine.sync(owner, 'slow')
    await firstRequest.promise
    const windowPassed = await stillRunningAShortOfTheWindow(syncing, startedAt + limits.stallAfterMs)
    expect(await syncing).toMatchObject({
      status: 'failed',
      error: `events failed: ${STALLED}`,
      records: 0,
    })
    expect(performance.now() - windowPassed).toBeLessThan(1000)
    expect(requests).toBeGreaterThanOrEqual(1)
  })

  test('does not count a declared Retry-After wait against the run', async () => {
    const engine = await open()
    const retryAfterMs = 150
    let requests = 0
    behaviour.requestUrl = serveApi(async () => {
      if (++requests === 1) {
        return new Response('slow down', {
          status: 429,
          headers: { 'retry-after': `${retryAfterMs / 1000}` },
        })
      }
      moveClock(retryAfterMs + limits.stallAfterMs - 1)
      await watchdogChecks()
      return Response.json({ ids: [1, 2, 3] })
    })
    expect(await engine.sync(owner, 'slow')).toMatchObject({ status: 'succeeded', records: 3 })
    expect(requests).toBe(2)
  })
})
