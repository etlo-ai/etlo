import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { allConnectors, SPINNING_PAGE_TAKEN_LOG } from '../testing/connectors.ts'
import {
  cleanup,
  closeTestEngine,
  onCleanup,
  openTestEngine,
  owner,
  until,
  workspaceOf,
} from '../testing/harness.ts'
import { limits, open, untilReading, withoutStalls } from './isolation-fixtures.ts'

afterEach(cleanup)

function liveChildren() {
  const listed = Bun.spawnSync(['pgrep', '-P', String(process.pid)]).stdout.toString()
  return listed.split('\n').filter((line) => line.trim() !== '')
}

describe('a connector stuck in a loop', () => {
  test('stopped by hand, its run is recorded as stopped once the grace period is over', async () => {
    const engine = await open(withoutStalls)
    expect(await engine.startSync(owner, 'spinning')).toEqual({ started: true })
    await untilReading(engine, 'spinning')

    const stopping = performance.now()
    const outcome = await engine.stopSync(owner, 'spinning')
    const waited = performance.now() - stopping

    expect(outcome).toMatchObject({ status: 'stopped', records: 1 })
    expect(waited).toBeLessThan(limits.graceMs + 1000)
    expect(engine.isSyncing(owner, 'spinning')).toBe(false)
  })

  test('the stall watchdog fails its stream and kills its process, and the stalls never pause its schedule', async () => {
    const shortForThreeStalls = { stallAfterMs: 250, graceMs: 100 }
    const engine = await open(shortForThreeStalls)
    await workspaceOf(engine).saveSource({
      id: 'spinning',
      name: 'spinning',
      connector: 'test_spinning',
      config: {},
      schedule: { everyMinutes: 60 },
    })

    for (let stall = 0; stall < 3; stall++) {
      const started = performance.now()
      const outcome = await engine.sync(owner, 'spinning')
      expect(outcome).toMatchObject({
        status: 'failed',
        error: 'items failed: no progress for 250 ms',
        records: 1,
      })
      expect(performance.now() - started).toBeLessThan(
        shortForThreeStalls.stallAfterMs + shortForThreeStalls.graceMs + 1000,
      )
      expect(liveChildren()).toEqual([])
    }

    const statuses = await engine.sourceStatuses(owner)
    const spinning = statuses.find((s) => s.id === 'spinning')
    expect(spinning).toMatchObject({ schedulePaused: false, state: { kind: 'failed' } })
  })

  test('leaves the engine answering: another source syncs and a query runs meanwhile', async () => {
    const engine = await open(withoutStalls)
    await engine.startSync(owner, 'spinning')
    await untilReading(engine, 'spinning')

    expect((await engine.sync(owner, 'demo')).status).toBe('succeeded')
    const answer = await engine.query(owner, 'select 42 as answer')
    expect(answer.rows).toEqual([{ answer: 42 }])

    expect(engine.isSyncing(owner, 'spinning')).toBe(true)
    await engine.stopSync(owner, 'spinning')
  })

  test('is killed when the engine closes, as is one stuck in a test, leaving no process behind', async () => {
    const withoutTestTimeout = { testTimeMs: 60_000 }
    const engine = await open({ ...withoutStalls, ...withoutTestTimeout })
    await engine.startSync(owner, 'spinning')
    const progress: string[] = []
    const tested = engine.testConnector(owner, 'test_spinning', undefined, (line) => progress.push(line))
    await untilReading(engine, 'spinning')
    await until(
      () => progress,
      (lines) => lines.includes(SPINNING_PAGE_TAKEN_LOG),
    )
    expect(liveChildren()).toHaveLength(2)

    await closeTestEngine(engine)

    expect(liveChildren()).toEqual([])
    const outcome = await tested
    if (outcome.status !== 'tested') throw new Error(`The test didn't run: ${outcome.status}`)
    expect(outcome.result.streams[0]!.error).toBe('The engine is closing')
  })

  test('left behind by an engine that died is ended by the next engine on its workspace', async () => {
    const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
    onCleanup(() => rm(root, { recursive: true, force: true }))
    const dying = Bun.spawn([process.execPath, '-e', engineSyncingSpinning(root)], {
      cwd: import.meta.dir,
      stdout: 'pipe',
      stderr: 'inherit',
    })
    onCleanup(() => dying.kill('SIGKILL'))
    const said = await dying.stdout.getReader().read()
    expect(new TextDecoder().decode(said.value)).toContain('spinning')
    const [connector] = childrenOf(dying.pid)
    expect(connector).toBeDefined()
    onCleanup(() => killIfRunning(connector!))
    const beforeItsLoop = cpuSecondsOf(connector!)
    await until(
      () => cpuSecondsOf(connector!),
      (seconds) => seconds >= beforeItsLoop + CPU_SECONDS_ONLY_ITS_LOOP_SPENDS,
    )

    dying.kill('SIGKILL')
    await dying.exited
    expect(running(connector!)).toBe(true)
    await openTestEngine({ root, connectors: allConnectors })

    await until(
      () => running(connector!),
      (runs) => !runs,
    )
  })
})

function engineSyncingSpinning(root: string) {
  const module = (name: string) => JSON.stringify(new URL(name, import.meta.url).pathname)
  return `
    const { openTestEngine, owner, until, workspaceOf } = await import(${module('../testing/harness.ts')})
    const { allConnectors } = await import(${module('../testing/connectors.ts')})
    const engine = await openTestEngine({ root: ${JSON.stringify(root)}, connectors: allConnectors, subprocess: true })
    await workspaceOf(engine).saveSource({ id: 'spinning', name: 'spinning', connector: 'test_spinning', config: {} })
    await engine.startSync(owner, 'spinning')
    await until(
      async () => (await engine.sourceStatuses(owner)).find((s) => s.id === 'spinning')?.progress?.records ?? 0,
      (records) => records > 0,
    )
    console.log('spinning')
    await Bun.sleep(60_000)
  `
}

function childrenOf(parent: number) {
  const listed = Bun.spawnSync(['pgrep', '-P', String(parent)]).stdout.toString()
  return listed.split('\n').filter((line) => line.trim() !== '')
}

function running(pid: string) {
  const state = Bun.spawnSync(['ps', '-o', 'stat=', '-p', pid]).stdout.toString().trim()
  const isZombie = state.startsWith('Z')
  return state !== '' && !isZombie
}

const CPU_SECONDS_ONLY_ITS_LOOP_SPENDS = 0.05

function cpuSecondsOf(pid: string) {
  const time = Bun.spawnSync(['ps', '-o', 'time=', '-p', pid]).stdout.toString().trim()
  return time.split(':').reduce((seconds, part) => seconds * 60 + Number(part), 0)
}

function killIfRunning(pid: string) {
  if (running(pid)) process.kill(Number(pid), 'SIGKILL')
}
