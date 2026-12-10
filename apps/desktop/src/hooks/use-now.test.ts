import { afterEach, beforeEach, expect, jest, test } from 'bun:test'
import { createClock } from '~/hooks/use-now'

const MINUTE = 60_000
const START = Date.parse('2026-11-21T10:00:30Z')

beforeEach(() => {
  jest.useFakeTimers({ now: START })
})
afterEach(() => {
  jest.useRealTimers()
})

test('a listener hears each minute go by, and the clock reads the time of the last', () => {
  const clock = createClock(MINUTE)
  let heard = 0
  const stop = clock.subscribe(() => heard++)
  expect(clock.read()).toBe(START)

  jest.advanceTimersByTime(MINUTE)
  expect(heard).toBe(1)
  expect(clock.read()).toBe(START + MINUTE)

  jest.advanceTimersByTime(2 * MINUTE)
  expect(heard).toBe(3)
  expect(clock.read()).toBe(START + 3 * MINUTE)
  stop()
})

test('the clock reads one time between two ticks, so every reader agrees', () => {
  const clock = createClock(MINUTE)
  const stop = clock.subscribe(() => {})
  jest.advanceTimersByTime(MINUTE + 20_000)
  expect(clock.read()).toBe(START + MINUTE)
  stop()
})

test('two listeners share one timer, which stops when the last of them leaves', () => {
  const clock = createClock(MINUTE)
  const stopFirst = clock.subscribe(() => {})
  const stopSecond = clock.subscribe(() => {})
  expect(jest.getTimerCount()).toBe(1)
  stopFirst()
  expect(jest.getTimerCount()).toBe(1)
  stopSecond()
  expect(jest.getTimerCount()).toBe(0)
})

test('the first to listen counts from the time it came, not from when the clock was made', () => {
  const clock = createClock(MINUTE)
  jest.advanceTimersByTime(31_000)
  const stop = clock.subscribe(() => {})
  expect(clock.read()).toBe(START + 31_000)

  jest.advanceTimersByTime(MINUTE)
  expect(clock.read()).toBe(START + 31_000 + MINUTE)
  stop()
})

test('a view that takes over from the last listener counts from the time now', () => {
  const clock = createClock(MINUTE)
  const stopFirst = clock.subscribe(() => {})
  jest.advanceTimersByTime(45_000)
  expect(clock.read()).toBe(START)
  stopFirst()
  const stopNext = clock.subscribe(() => {})
  expect(clock.read()).toBe(START + 45_000)
  stopNext()
})

test('a computer whose clock was set back while nobody listened is read at its new time', () => {
  const clock = createClock(MINUTE)
  clock.subscribe(() => {})()
  jest.setSystemTime(START - 60 * MINUTE)
  const stop = clock.subscribe(() => {})
  expect(clock.read()).toBe(START - 60 * MINUTE)
  stop()
})
