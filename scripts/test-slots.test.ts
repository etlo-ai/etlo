import { afterEach, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  commandWithPriority,
  holders,
  parseSlotArgs,
  slotCount,
  take,
  tryTake,
  waitMessage,
  type Holder,
  type Slots,
} from './test-slots'

const dirs: string[] = []

function slots(count: number): Slots {
  const dir = mkdtempSync(join(tmpdir(), 'etlo-test-slots-'))
  dirs.push(dir)
  return { dir, count }
}

function heldBy(one: Slots, holder: Holder) {
  mkdirSync(join(one.dir, '0'), { recursive: true })
  writeFileSync(join(one.dir, '0', 'holder.json'), JSON.stringify(holder))
}

async function endedPid() {
  const ended = Bun.spawn(['true'])
  await ended.exited
  return ended.pid
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

test('as many runs hold a slot as there are slots, and a released slot is free again', () => {
  const two = slots(2)
  const first = tryTake(two)
  const second = tryTake(two)
  expect([first?.path, second?.path]).toEqual([join(two.dir, '0'), join(two.dir, '1')])
  expect(tryTake(two)).toBeUndefined()
  expect(holders(two)).toEqual([
    { pids: [process.pid], cwd: process.cwd() },
    { pids: [process.pid], cwd: process.cwd() },
  ])

  first?.release()
  expect(tryTake(two)?.path).toBe(join(two.dir, '0'))
})

test('a slot whose holders have all ended is taken over', async () => {
  const one = slots(1)
  heldBy(one, { pids: [await endedPid(), await endedPid()], cwd: '/elsewhere' })

  expect(tryTake(one)?.path).toBe(join(one.dir, '0'))
})

test("a slot stays held while its test run runs, though the run's wrapper has ended", async () => {
  const one = slots(1)
  heldBy(one, { pids: [await endedPid(), process.pid], cwd: '/elsewhere' })

  expect(tryTake(one)).toBeUndefined()
})

test('a slot taken but never claimed is held at first and taken over once it is old', () => {
  const one = slots(1)
  const path = join(one.dir, '0')
  mkdirSync(path, { recursive: true })
  expect(tryTake(one)).toBeUndefined()

  const minuteAgo = new Date(Date.now() - 60_000)
  utimesSync(path, minuteAgo, minuteAgo)
  expect(tryTake(one)?.path).toBe(path)
})

test('the holder records a second process', () => {
  const one = slots(1)
  tryTake(one)?.addPid(4242)

  expect(holders(one)).toEqual([{ pids: [process.pid, 4242], cwd: process.cwd() }])
})

test('a run waits for a slot, saying once who holds them, and takes the first to come free', async () => {
  const one = slots(1)
  const held = tryTake(one)
  const waits: Holder[][] = []
  const told = Promise.withResolvers<void>()
  const waiting = take(one, (found) => {
    waits.push(found)
    told.resolve()
  })
  await told.promise
  held?.release()

  expect((await waiting).path).toBe(join(one.dir, '0'))
  expect(waits).toEqual([[{ pids: [process.pid], cwd: process.cwd() }]])
})

test('runs take one slot at a time unless ETLO_TEST_SLOTS says otherwise', () => {
  expect(slotCount(undefined)).toBe(1)
  expect(slotCount('3')).toBe(3)
  expect(() => slotCount('0')).toThrow('ETLO_TEST_SLOTS is 0; set it to a whole number of 1 or more.')
})

test('a waiting run names who holds the slot, and counts the slots only when there are several', () => {
  const holder = { pids: [4242], cwd: '/worktrees/other-session' }

  expect(waitMessage({ dir: '', count: 1 }, [holder])).toBe(
    'Waiting for the test slot, held by other-session (pid 4242). Runs from every worktree take turns, ' +
      'so a wait can take a few minutes: give this command a longer timeout.',
  )
  expect(waitMessage({ dir: '', count: 2 }, [])).toStartWith(
    'Waiting for one of the 2 test slots, held by a run just starting.',
  )
})

test('commands run under nice on Unix and unchanged on Windows', () => {
  expect(commandWithPriority(['bun', 'scripts/test.ts'], 'darwin')).toEqual([
    'nice',
    '-n',
    '10',
    'bun',
    'scripts/test.ts',
  ])
  expect(commandWithPriority(['bun', 'scripts/test.ts'], 'win32')).toEqual(['bun', 'scripts/test.ts'])
})

test('parseSlotArgs selects the static pool when requested and rejects unknown pools', () => {
  expect(parseSlotArgs(['bun', 'scripts/test.ts'])).toEqual({
    kind: { folder: 'etlo-test-slots', envVar: 'ETLO_TEST_SLOTS', label: 'test' },
    command: ['bun', 'scripts/test.ts'],
  })
  expect(parseSlotArgs(['--slot=static', 'bun', 'scripts/run-quietly.ts'])).toEqual({
    kind: { folder: 'etlo-static-slots', envVar: 'ETLO_STATIC_SLOTS', label: 'static check' },
    command: ['bun', 'scripts/run-quietly.ts'],
  })
  expect(parseSlotArgs(['--slot=proof', 'bun', 'scripts/proof.ts'])).toEqual({
    kind: { folder: 'etlo-proof-slots', envVar: 'ETLO_PROOF_SLOTS', label: 'proof' },
    command: ['bun', 'scripts/proof.ts'],
  })
  expect(() => parseSlotArgs(['--slot=bogus', 'bun'])).toThrow(
    'Unknown slot bogus; use one of: test, static, proof.',
  )
  expect(waitMessage({ dir: '', count: 1 }, [{ pids: [9], cwd: '/w/a' }], 'static check')).toStartWith(
    'Waiting for the static check slot, held by a (pid 9).',
  )
})
