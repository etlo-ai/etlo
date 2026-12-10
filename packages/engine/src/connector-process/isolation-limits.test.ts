import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, owner } from '../testing/harness.ts'
import { limits, open, withoutStalls } from './isolation-fixtures.ts'

afterEach(cleanup)

describe('a test run of a connector stuck in a loop', () => {
  test('ends at the test time limit, saying so for the stream it was reading', async () => {
    const engine = await open()

    const started = performance.now()
    const outcome = await engine.testConnector(owner, 'test_spinning')
    const took = performance.now() - started

    if (outcome.status !== 'tested') throw new Error(`The test didn't run: ${outcome.status}`)
    expect(outcome.result.ok).toBe(false)
    expect(outcome.result.streams).toMatchObject([
      { stream: 'items', error: expect.stringMatching(/^The test ran out of time/) },
    ])
    expect(took).toBeGreaterThanOrEqual(limits.testTimeMs)
    expect(took).toBeLessThan(limits.testTimeMs + limits.graceMs + 1000)
  })
})

describe('a connector whose process dies', () => {
  test('killed mid-read, it fails only the stream it was reading: the next reads in a fresh process', async () => {
    const engine = await open()

    const outcome = await engine.sync(owner, 'crashing')

    expect(outcome.status).toBe('partial')
    expect(outcome.error).toStartWith(
      'more failed: The connector process exited unexpectedly (signal SIGKILL)',
    )
    const [run] = await engine.syncHistory(owner, 'crashing', 1)
    expect(run?.streams?.map(({ stream, status }) => [stream, status])).toEqual([
      ['items', 'succeeded'],
      ['more', 'failed'],
      ['after', 'succeeded'],
    ])
    for (const table of ['items', 'after']) {
      const kept = await engine.query(owner, `select count(*)::int as n from crashing.${table}`)
      expect(kept.rows).toEqual([{ n: 2 }])
    }
  })

  test('allocating without bound is killed at the memory limit, failing its run, and the engine goes on', async () => {
    const engine = await open(withoutStalls)

    const outcome = await engine.sync(owner, 'hungry')

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toStartWith('items failed: The connector used more than 256 MB of memory')
    const [run] = await engine.syncHistory(owner, 'hungry', 1)
    expect(run?.peakMemoryBytes).toBeGreaterThan(limits.memoryBytes)
    expect((await engine.sync(owner, 'demo')).status).toBe('succeeded')
  })
})
