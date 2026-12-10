import { describe, expect, test } from 'bun:test'
import { until } from '../testing/harness.ts'
import { IdleGcScheduler } from './idle-gc.ts'

describe('IdleGcScheduler', () => {
  test('debounces schedules, skips collection while busy, runs when idle, and cancels on close', async () => {
    let busy = true
    let collections = 0
    const scheduler = new IdleGcScheduler({
      delayMs: 5,
      isBusy: () => busy,
      collect: () => {
        collections++
      },
    })

    scheduler.schedule()
    await until(
      () => scheduler['timer'] === null,
      (done) => done,
    )
    expect(collections).toBe(0)

    busy = false
    scheduler.schedule()
    scheduler.schedule()
    await until(
      () => collections,
      (count) => count >= 1,
    )
    expect(collections).toBe(1)

    scheduler.schedule()
    scheduler.close()
    scheduler.schedule()
    expect(scheduler['timer']).toBeNull()
    expect(collections).toBe(1)
  })
})
