import { expect, test } from 'bun:test'
import { splitIsolation, workerBudget, workerCount } from './test'

test('workerCount caps default parallelism and validates ETLO_TEST_WORKERS', () => {
  expect(workerCount(undefined, 18)).toBe(16)
  expect(workerCount(undefined, 4)).toBe(4)
  expect(workerCount(undefined, 0)).toBe(1)
  expect(workerCount('12', 18)).toBe(12)
  expect(() => workerCount('0', 18)).toThrow('ETLO_TEST_WORKERS is 0; set it to a whole number of 1 or more.')
  expect(() => workerCount('abc', 18)).toThrow(
    'ETLO_TEST_WORKERS is abc; set it to a whole number of 1 or more.',
  )
})

test('workerBudget shares the total budget between DOM and main runs without oversubscribing', () => {
  expect(workerBudget(8, false)).toEqual({ main: 8, dom: 0 })
  expect(workerBudget(8, true)).toEqual({ main: 6, dom: 2 })
  expect(workerBudget(6, true)).toEqual({ main: 5, dom: 1 })
  expect(workerBudget(2, true)).toEqual({ main: 1, dom: 1 })
  expect(workerBudget(1, true)).toEqual({ main: 1, dom: 1 })
})

test('splitIsolation preserves --changed and --pass-with-no-tests across DOM and node targets', () => {
  expect(
    splitIsolation(['--changed=abc123', '--pass-with-no-tests', 'packages', 'apps/desktop/src']),
  ).toEqual({
    domArgs: ['--isolate', '--changed=abc123', '--pass-with-no-tests', 'apps/desktop/src'],
    mainArgs: ['--no-isolate', '--changed=abc123', '--pass-with-no-tests', 'packages'],
  })
})
