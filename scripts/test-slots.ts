import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { isProcessAlive, resolveGitCommonDir } from './process-utils'

export interface Slots {
  dir: string
  count: number
}

export interface Holder {
  pids: number[]
  cwd: string
}

export interface HeldSlot {
  path: string
  addPid(pid: number): void
  release(): void
}

const UNCLAIMED_MS = 10_000
const POLL_MS = 500

function holderOf(path: string): Holder | undefined {
  try {
    return JSON.parse(readFileSync(join(path, 'holder.json'), 'utf8')) as Holder
  } catch {
    return undefined
  }
}

function writeHolderAtomically(slots: Slots, path: string, holder: Holder) {
  const draft = join(slots.dir, `.holder-${process.pid}.json`)
  writeFileSync(draft, JSON.stringify(holder))
  renameSync(draft, join(path, 'holder.json'))
}

function olderThan(path: string, ms: number): boolean {
  try {
    return Date.now() - statSync(path).mtimeMs > ms
  } catch {
    return false
  }
}

function abandoned(path: string): boolean {
  const holder = holderOf(path)
  if (holder) return !holder.pids.some(isProcessAlive)
  return olderThan(path, UNCLAIMED_MS)
}

function reclaim(slots: Slots) {
  const guard = join(slots.dir, '.reclaim')
  if (olderThan(guard, UNCLAIMED_MS)) rmSync(guard, { recursive: true, force: true })
  try {
    mkdirSync(guard)
  } catch {
    return
  }
  try {
    for (let index = 0; index < slots.count; index++) {
      const path = join(slots.dir, String(index))
      if (abandoned(path)) rmSync(path, { recursive: true, force: true })
    }
  } finally {
    rmSync(guard, { recursive: true, force: true })
  }
}

export function holders(slots: Slots): Holder[] {
  const found = Array.from({ length: slots.count }, (_, index) => holderOf(join(slots.dir, String(index))))
  return found.filter((holder) => holder !== undefined)
}

export function tryTake(slots: Slots): HeldSlot | undefined {
  mkdirSync(slots.dir, { recursive: true })
  reclaim(slots)
  for (let index = 0; index < slots.count; index++) {
    const path = join(slots.dir, String(index))
    try {
      // Bun: mkdirSync throws when the folder exists, so of the runs creating one at once only one succeeds.
      mkdirSync(path)
    } catch {
      continue
    }
    const holder: Holder = { pids: [process.pid], cwd: process.cwd() }
    writeHolderAtomically(slots, path, holder)
    return {
      path,
      addPid: (pid) => writeHolderAtomically(slots, path, { ...holder, pids: [...holder.pids, pid] }),
      release: () => rmSync(path, { recursive: true, force: true }),
    }
  }
  return undefined
}

export async function take(slots: Slots, onWait: (holders: Holder[]) => void): Promise<HeldSlot> {
  let waited = false
  for (;;) {
    const slot = tryTake(slots)
    if (slot) return slot
    if (!waited) onWait(holders(slots))
    waited = true
    await Bun.sleep(POLL_MS)
  }
}

export interface SlotKind {
  folder: string
  envVar: string
  label: string
}

const TEST_SLOT: SlotKind = { folder: 'etlo-test-slots', envVar: 'ETLO_TEST_SLOTS', label: 'test' }
const STATIC_SLOT: SlotKind = {
  folder: 'etlo-static-slots',
  envVar: 'ETLO_STATIC_SLOTS',
  label: 'static check',
}
const PROOF_SLOT: SlotKind = {
  folder: 'etlo-proof-slots',
  envVar: 'ETLO_PROOF_SLOTS',
  label: 'proof',
}

const SLOT_KINDS: Record<string, SlotKind> = {
  test: TEST_SLOT,
  static: STATIC_SLOT,
  proof: PROOF_SLOT,
}

export function parseSlotArgs(argv: string[]): { kind: SlotKind; command: string[] } {
  const first = argv[0]
  if (!first?.startsWith('--slot=')) return { kind: TEST_SLOT, command: argv }
  const name = first.slice('--slot='.length)
  const kind = SLOT_KINDS[name]
  if (!kind) {
    throw new Error(`Unknown slot ${name}; use one of: ${Object.keys(SLOT_KINDS).join(', ')}.`)
  }
  return { kind, command: argv.slice(1) }
}

export function slotCount(setting: string | undefined, envVar = 'ETLO_TEST_SLOTS'): number {
  const count = Number(setting ?? '1')
  if (!Number.isInteger(count) || count < 1) {
    throw new Error(`${envVar} is ${setting}; set it to a whole number of 1 or more.`)
  }
  return count
}

function repoSlots(kind: SlotKind): Slots | undefined {
  const commonDir = resolveGitCommonDir()
  if (!commonDir) return undefined
  return {
    dir: join(commonDir, kind.folder),
    count: slotCount(process.env[kind.envVar], kind.envVar),
  }
}

export function waitMessage(slots: Slots, held: Holder[], label = 'test'): string {
  const where =
    held.map((holder) => `${basename(holder.cwd)} (pid ${holder.pids[0]})`).join(', ') ||
    'a run just starting'
  const slot = slots.count === 1 ? `the ${label} slot` : `one of the ${slots.count} ${label} slots`
  return (
    `Waiting for ${slot}, held by ${where}. Runs from every worktree take turns, ` +
    'so a wait can take a few minutes: give this command a longer timeout.'
  )
}

export function commandWithPriority(
  command: string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  return platform === 'win32' ? command : ['nice', '-n', '10', ...command]
}

if (import.meta.main) {
  const { kind, command } = parseSlotArgs(process.argv.slice(2))
  if (command.length === 0) {
    throw new Error(
      'Give the command to run: bun scripts/test-slots.ts [--slot=test|static] <command> [args...]',
    )
  }
  const slots = repoSlots(kind)
  const slot = slots && (await take(slots, (held) => console.error(waitMessage(slots, held, kind.label))))
  const run = Bun.spawn(commandWithPriority(command), { stdio: ['inherit', 'inherit', 'inherit'] })
  slot?.addPid(run.pid)
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => run.kill(signal))
  const code = await run.exited
  slot?.release()
  process.exit(code)
}
