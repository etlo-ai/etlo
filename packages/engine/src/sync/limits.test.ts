import { expect, test } from 'bun:test'
import { until } from '../testing/harness.ts'
import { DEFAULT_MAX_SYNCS, DEFAULT_RUN_LIMITS, maxSyncsFromEnv, Paced, RunWatchdog } from './limits.ts'

test('a paced task takes its first turn only after the gap, and one turn at a time', async () => {
  let now = 0
  const paced = new Paced(5_000, () => now)
  expect(paced.due).toBe(false)
  now = 5_000
  expect(paced.due).toBe(true)

  const release = Promise.withResolvers<void>()
  const turn = paced.turn(() => release.promise)
  now = 60_000
  expect(paced.due).toBe(false)
  release.resolve()
  await turn
})

test('a paced task rests for the gap or twenty times what its last turn took, whichever is longer, a failed turn too', async () => {
  let now = 5_000
  const paced = new Paced(5_000, () => now)
  const taking =
    (ms: number, fails = false) =>
    async () => {
      now += ms
      if (fails) throw new Error('failed')
    }
  await paced.turn(taking(100))
  now = 10_099
  expect(paced.due).toBe(false)
  now = 10_100
  expect(paced.due).toBe(true)
  await expect(paced.turn(taking(1_000, true))).rejects.toThrow('failed')
  now = 31_099
  expect(paced.due).toBe(false)
  now = 31_100
  expect(paced.due).toBe(true)
})

test('a task asked for while the pace rests starts once the rest is over, and only the latest one asked for', async () => {
  let now = 0
  const paced = new Paced(20, () => now)
  const started: string[] = []
  paced.whenDue(() => started.push('first'))
  paced.whenDue(() => started.push('second'))
  expect(started).toEqual([])
  now = 20
  await until(
    () => started,
    (all) => all.length > 0,
  )
  expect(started).toEqual(['second'])
})

test('a task asked for while due starts at once', () => {
  let now = 0
  const paced = new Paced(20, () => now)
  now = 20
  const started: string[] = []
  paced.whenDue(() => started.push('now'))
  expect(started).toEqual(['now'])
})

test('a task asked for during a turn waits for that turn and the rest after it', async () => {
  let now = 20
  const paced = new Paced(20, () => now)
  const release = Promise.withResolvers<void>()
  const turn = paced.turn(() => release.promise)
  const started: string[] = []
  paced.whenDue(() => started.push('after'))
  release.resolve()
  await turn
  // oxlint-disable-next-line etlo/no-sleep-in-tests -- a quiet period: past the rest's timer, which finds the rest not over yet
  await Bun.sleep(40)
  expect(started).toEqual([])
  now = 40
  await until(
    () => started,
    (all) => all.length > 0,
  )
  expect(started).toEqual(['after'])
})

test('a stopped pace starts no task that was waiting', async () => {
  let now = 0
  const paced = new Paced(20, () => now)
  const started: string[] = []
  paced.whenDue(() => started.push('waiting'))
  paced.stop()
  now = 20
  // oxlint-disable-next-line etlo/no-sleep-in-tests -- a quiet period: past the moment the dropped task would have started
  await Bun.sleep(40)
  expect(started).toEqual([])
})

test('four syncs run at once on every machine unless ETLO_MAX_SYNCS says otherwise', () => {
  expect(DEFAULT_MAX_SYNCS).toBe(4)
})

test('ETLO_MAX_SYNCS overrides it with a whole number from 1 up, and refuses anything else', () => {
  expect(maxSyncsFromEnv(undefined)).toBeUndefined()
  expect(maxSyncsFromEnv('')).toBeUndefined()
  expect(maxSyncsFromEnv('1')).toBe(1)
  expect(maxSyncsFromEnv('24')).toBe(24)
  for (const bad of ['0', '-3', '2.5', 'four']) {
    expect(() => maxSyncsFromEnv(bad)).toThrow(
      `ETLO_MAX_SYNCS is "${bad}": set it to how many syncs may run at once`,
    )
  }
})

test('RunWatchdog advances purely from an injected clock', () => {
  let nowMs = Date.parse('2026-03-01T00:00:00.000Z')
  const watchdog = new RunWatchdog(
    { ...DEFAULT_RUN_LIMITS, stallAfterMs: 5_000 },
    undefined,
    () => new Date(nowMs),
  )

  nowMs += 4_999
  expect(watchdog.check()).toBeNull()

  watchdog.progress({
    stream: 'orders',
    partition: null,
    streamsDone: 0,
    streamsTotal: 1,
    records: 10,
    pages: 1,
    commits: 0,
    message: 'reading',
  })
  nowMs += 4_999
  expect(watchdog.check()).toBeNull()

  watchdog.waiting(nowMs + 10_000)
  nowMs += 12_000
  expect(watchdog.check()).toBeNull()

  nowMs += 3_000
  expect(watchdog.check()).toBe('stalled')
})
