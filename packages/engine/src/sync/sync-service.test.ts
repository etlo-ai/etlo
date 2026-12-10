import { afterAll, afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { Database as Sqlite } from 'bun:sqlite'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import {
  noDial,
  defineConnector,
  ParentFailed,
  RepairNeeded,
  SignInNeeded,
  type Connector,
  type ConnectorContext,
  redact,
  type StreamSchema,
} from '@etlo/connector-sdk'
import { MetaDatabase, SCHEDULER } from '../db/meta/index.ts'
import { Revisions } from '../db/revisions.ts'
import { loggerFor } from '../shared/log.ts'
import { cleanup, InProcessLauncher, onCleanup, temporaryFolder, until } from '../testing/harness.ts'
import { createMemoryDuckDbPool } from '../testing/sync-reset.ts'
import type { EngineEvent, SourceDef, SyncStatus } from '../shared/types.ts'
import { Workspace } from '../workspace/workspace.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import { DEFAULT_MAX_SYNCS, type RunLimits } from './limits.ts'
import { LocalRunner } from './local-runner.ts'
import { NOTHING_READ } from './run-in-progress.ts'
import { SyncLine } from './sync-line.ts'
import { SyncRefused, SyncService, type ConnectorFacts, type SyncServiceOptions } from './sync-service.ts'

afterEach(cleanup)

class Hold {
  private readonly arrived = Promise.withResolvers<void>()
  private readonly released = Promise.withResolvers<void>()

  get reached() {
    return this.arrived.promise
  }

  release() {
    this.released.resolve()
  }

  async wait(signal: AbortSignal) {
    this.arrived.resolve()
    const stopped = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
    )
    await Promise.race([this.released.promise, stopped])
  }
}

interface Logging {
  lines: string[]
  hold?: Hold
}

interface Partitioned {
  total: number
  hold: Hold
}

interface Starting {
  starting: Hold
}

interface SecondStream {
  second: Hold
}

type RunScript =
  | 'succeed'
  | 'empty'
  | 'fail'
  | 'sign in'
  | 'partial'
  | 'needs repair'
  | 'needs repair, child skipped'
  | 'both'
  | Hold
  | Starting
  | SecondStream
  | Logging
  | Partitioned

const TWO_STREAMS: RunScript[] = ['partial', 'needs repair', 'needs repair, child skipped', 'both']

const hasTwoStreams = (script: RunScript) =>
  TWO_STREAMS.includes(script) || (typeof script === 'object' && 'second' in script)

function scriptedConnector(script: RunScript): Connector {
  return defineConnector({
    id: 'scripted',
    name: 'Scripted',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    async discover(ctx) {
      if (typeof script === 'object' && 'starting' in script) await script.starting.wait(ctx.signal)
      const events: StreamSchema = {
        name: 'events',
        syncMode: 'incremental',
        primaryKey: ['id'],
        columns: { id: 'BIGINT' },
      }
      return hasTwoStreams(script) ? [events, { ...events, name: 'notes' }] : [events]
    },
    async *read(ctx, { stream }) {
      if (script === 'empty') return
      if (typeof script === 'object' && 'second' in script && stream.name === 'notes') {
        await script.second.wait(ctx.signal)
      }
      const repairing = script === 'needs repair' || script === 'needs repair, child skipped'
      if (repairing && stream.name === 'events') {
        throw new RepairNeeded('events', 'it read no rows where it had some')
      }
      if (script === 'needs repair, child skipped' && stream.name === 'notes') {
        throw new ParentFailed(
          'notes',
          'events',
          new RepairNeeded('events', 'it read no rows where it had some'),
        )
      }
      if (script === 'fail' || (script === 'partial' && stream.name === 'events')) {
        throw new Error('connection reset')
      }
      if (script === 'sign in') throw new SignInNeeded('Scripted', 'its session expired')
      if (script instanceof Hold) await script.wait(ctx.signal)
      if (typeof script === 'object' && 'total' in script) {
        for (let number = 1; number <= script.total; number++) {
          ctx.trace?.({ type: 'partition', stream: 'events', number, total: script.total, kind: 'partition' })
          if (number === script.total) await script.hold.wait(ctx.signal)
          yield { type: 'records', records: [{ id: number }] }
        }
        return
      }
      if (typeof script === 'object' && 'lines' in script) {
        for (const line of script.lines) ctx.log(line)
        await script.hold?.wait(ctx.signal)
      }
      yield { type: 'records', records: [{ id: 1 }, { id: 2 }] }
      yield { type: 'checkpoint', state: { page: 1 } }
    },
  })
}

class GatedWorkspace extends Workspace {
  listings = 0
  private held: { arrived: () => void; released: Promise<void> } | undefined

  holdNextListing() {
    const arrived = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    this.held = { arrived: arrived.resolve, released: released.promise }
    return { reached: arrived.promise, release: () => released.resolve() }
  }

  override async sources() {
    this.listings++
    const held = this.held
    this.held = undefined
    if (held) {
      held.arrived()
      await held.released
    }
    return super.sources()
  }
}

interface Harness {
  service: SyncService
  workspace: GatedWorkspace
  meta: MetaDatabase
  events: EngineEvent[]
  opened: string[]
  serviceLogLines: string[]
  script(sourceId: string, ...runs: RunScript[]): void
  readonly refreshes: number
  facts: {
    connector: (source: SourceDef) => ConnectorFacts
    browserHost: boolean
  }
  mask: SyncServiceOptions['mask']
}

const BUILT_IN: ConnectorFacts = {
  name: 'Scripted',
  origin: 'builtin',
  editable: false,
  readsWebsite: false,
  streams: [],
}

function source(id: string, scheduled = true): SourceDef {
  const base = { id, name: id, connector: 'scripted', config: {} }
  return scheduled ? { ...base, schedule: { everyMinutes: 60 } } : base
}

const duckPool = createMemoryDuckDbPool()
afterAll(() => duckPool.closeAll())

async function openHarness(
  sources: SourceDef[],
  limits: Partial<RunLimits> = {},
  line = new SyncLine(DEFAULT_MAX_SYNCS),
): Promise<Harness> {
  const root = await temporaryFolder('etlo-sync-service-')
  await mkdir(join(root, 'sources'), { recursive: true })
  const workspace = new GatedWorkspace(root)
  for (const def of sources) await workspace.saveSource(def)

  const meta = MetaDatabase.open(workspace.metadataPath)
  onCleanup(() => meta.close())
  const db = await duckPool.borrow(sources.map((s) => s.id))

  const events: EngineEvent[] = []
  const opened: string[] = []
  const serviceLogLines: string[] = []
  const scripts = new Map<string, RunScript[]>()
  let refreshes = 0
  const facts: Harness['facts'] = { connector: () => BUILT_IN, browserHost: false }
  const destination = new DuckDBDestination(db)
  const runner = new LocalRunner({
    destination,
    async open(def, signal) {
      opened.push(def.id)
      const next = scripts.get(def.id)?.shift() ?? 'succeed'
      const ctx: ConnectorContext = {
        config: def.config,
        secrets: {},
        fetch,
        dial: noDial,
        log: () => {},
        debug: () => {},
        signal,
      }
      const connector = scriptedConnector(next)
      const launcher = new InProcessLauncher([connector])
      const start = {
        config: ctx.config,
        secrets: ctx.secrets,
        hosts: [],
        hostKeys: {},
        guard: { allowPrivateNetwork: false, networkAccess: 'public' as const },
        fileAccess: 'process' as const,
        limits: {},
      }
      const session = await launcher.open({ kind: 'builtin', id: connector.id }, start)
      return {
        connector,
        session,
        ctx,
        changeNotes: [],
        readsSource: false,
        approval: { status: 'not-approved' as const },
      }
    },
    log: loggerFor(() => {}),
  })
  const service = new SyncService({
    workspace,
    runner,
    meta,
    revisions: new Revisions(db, meta),
    warehouse: db,
    state: destination.state,
    limits,
    line,
    emit: (event) => events.push(event),
    log: loggerFor((_level, message) => serviceLogLines.push(message)),
    refresh: async () => {
      refreshes++
    },
    connectorOf: async (def) => facts.connector(def),
    browserHostConnected: () => facts.browserHost,
    mask: (texts) => harness.mask(texts),
  })
  onCleanup(() => service.close())

  function script(sourceId: string, ...runs: RunScript[]) {
    const queue = scripts.get(sourceId) ?? []
    queue.push(...runs)
    scripts.set(sourceId, queue)
  }
  const harness: Harness = {
    service,
    workspace,
    meta,
    events,
    opened,
    serviceLogLines,
    script,
    get refreshes() {
      return refreshes
    },
    facts,
    mask: async (texts) => texts,
  }
  return harness
}

function runRows(h: Harness, sourceId: string) {
  const file = new Sqlite(h.workspace.metadataPath)
  try {
    return file
      .query<{ status: string; started_by: string }, [string]>(
        'select status, started_by from sync_runs where source_id = ? order by started_at, rowid',
      )
      .all(sourceId)
  } finally {
    file.close()
  }
}

function runtimeOf(h: Harness, sourceId: string) {
  return h.meta.sourceRuntime.get(sourceId)
}

const scheduleEvents = (h: Harness) => h.events.filter((event) => event.type === 'schedule')

describe('one run per source', () => {
  test('concurrent sync calls share one run, recorded under the first caller', async () => {
    const h = await openHarness([source('a')])
    const hold = new Hold()
    h.script('a', hold)

    const first = h.service.sync('a', 'ada')
    const second = h.service.sync('a', 'bob')
    await hold.reached
    const third = h.service.sync('a', 'cy')
    hold.release()
    const outcomes = await Promise.all([first, second, third])

    expect(outcomes[0]).toMatchObject({ status: 'succeeded', records: 2, changedTables: ['a.events'] })
    expect(outcomes[1]).toBe(outcomes[0])
    expect(outcomes[2]).toBe(outcomes[0])
    expect(h.opened).toEqual(['a'])
    expect(runRows(h, 'a')).toEqual([{ status: 'succeeded', started_by: 'ada' }])
    expect(h.service.isSyncing('a')).toBe(false)

    expect((await h.service.sync('a', 'bob')).status).toBe('succeeded')
    expect(h.opened).toEqual(['a', 'a'])
    expect(runRows(h, 'a').map((row) => row.started_by)).toEqual(['ada', 'bob'])
  })

  test('startSync on a syncing source starts nothing and leaves the run alone', async () => {
    const h = await openHarness([source('a')])
    const hold = new Hold()
    h.script('a', hold)
    const run = h.service.sync('a', 'ada')
    await hold.reached

    expect(await h.service.startSync('a', 'bob')).toEqual({ started: false })
    expect(h.service.syncProgress('a')).toMatchObject({ stopping: false })
    hold.release()
    expect((await run).status).toBe('succeeded')
    expect(h.opened).toEqual(['a'])
    expect(runRows(h, 'a')).toEqual([{ status: 'succeeded', started_by: 'ada' }])
  })

  test('a resync of a syncing source is refused, saying so, and leaves the run alone', async () => {
    const h = await openHarness([source('a')])
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    const hold = new Hold()
    h.script('a', hold)
    const run = h.service.sync('a', 'ada')
    await hold.reached

    const refused = h.service.resync('a', 'the source', 'bob')
    await expect(refused).rejects.toBeInstanceOf(SyncRefused)
    await expect(refused).rejects.toThrow(
      "a is syncing now, so the resync didn't start. Resync once this sync ends, or stop it first.",
    )
    expect(h.service.syncProgress('a')).toMatchObject({ stopping: false })
    hold.release()
    expect((await run).status).toBe('succeeded')
    expect(runRows(h, 'a').map((row) => row.started_by)).toEqual(['ada', 'ada'])
  })

  test('a resync starts a sync of the source, recorded under whoever asked', async () => {
    const h = await openHarness([source('a')])
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')

    expect(await h.service.resync('a', { stream: 'events' }, 'bob')).toEqual({ streams: ['events'] })
    expect(h.service.isSyncing('a')).toBe(true)
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    expect(runRows(h, 'a').map((row) => row.started_by)).toEqual(['ada', 'bob'])
  })
})

async function openSites(sources: SourceDef[], limits: Partial<RunLimits> = {}, line?: SyncLine) {
  const h = await openHarness(sources, limits, line)
  h.facts.connector = (def) => ({ ...BUILT_IN, readsWebsite: def.id.startsWith('site_') })
  h.facts.browserHost = true
  return h
}

describe('website syncs, one at a time', () => {
  test("a second website's sync waits for the first, while another source's sync runs at once", async () => {
    const h = await openSites([source('site_a'), source('site_b'), source('api')])
    const hold = new Hold()
    h.script('site_a', hold)
    const first = h.service.sync('site_a', 'ada')
    await hold.reached

    const second = h.service.sync('site_b', 'ada')
    expect((await h.service.sync('api', 'ada')).status).toBe('succeeded')
    expect(h.opened).toEqual(['site_a', 'api'])
    expect(h.service.syncProgress('site_b')).toMatchObject({
      message: 'Starts when the other website sync ends',
    })

    hold.release()
    expect((await first).status).toBe('succeeded')
    expect((await second).status).toBe('succeeded')
    expect(h.opened).toEqual(['site_a', 'api', 'site_b'])
  })

  test('a website sync stopped while it waits ends at once, and never reaches its connector', async () => {
    const h = await openSites([source('site_a'), source('site_b')])
    const hold = new Hold()
    h.script('site_a', hold)
    const first = h.service.sync('site_a', 'ada')
    await hold.reached
    const second = h.service.sync('site_b', 'ada')

    expect(await h.service.stopSync('site_b')).toMatchObject({ status: 'stopped', records: 0 })
    expect(await second).toMatchObject({ status: 'stopped' })
    hold.release()
    await first
    expect(h.opened).toEqual(['site_a'])
    expect(runRows(h, 'site_b')).toEqual([{ status: 'stopped', started_by: 'ada' }])
    expect((await h.service.sync('site_b', 'ada')).status).toBe('succeeded')
  })

  test("the time a website sync waits for its turn doesn't count toward a stall", async () => {
    onCleanup(() => setSystemTime())
    const startedAt = Date.now()
    setSystemTime(startedAt)
    const limits = { stallAfterMs: 40, checkEveryMs: 5 }
    const h = await openSites([source('site_a'), source('site_b')], limits)
    const hung = new Hold()
    const reading = new Hold()
    h.script('site_a', hung)
    h.script('site_b', { starting: reading })
    const first = h.service.sync('site_a', 'ada')
    await hung.reached
    const second = h.service.sync('site_b', 'ada')
    await until(() => h.service.syncProgress('site_b')?.queued, Boolean)

    setSystemTime(startedAt + limits.stallAfterMs)
    expect((await first).status).toBe('failed')
    await reading.reached
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- the watchdog checks on a real timer: these checks find the second sync with nothing read yet
    await Bun.sleep(limits.checkEveryMs * 6)
    reading.release()
    expect((await second).status).toBe('succeeded')
  })
})

describe("at most the sync line's maxSyncs at once", () => {
  test('a sync past the cap is queued, says so, and starts when a running one ends', async () => {
    const h = await openHarness([source('a'), source('b'), source('c')], {}, new SyncLine(2))
    const holdA = new Hold()
    const holdB = new Hold()
    h.script('a', holdA)
    h.script('b', holdB)
    const a = h.service.sync('a', 'ada')
    const b = h.service.sync('b', 'ada')
    await Promise.all([holdA.reached, holdB.reached])

    const c = h.service.sync('c', 'ada')
    await until(() => h.service.syncProgress('c')?.queued, Boolean)
    expect(h.service.syncProgress('c')).toMatchObject({
      queued: true,
      message: 'Starts when one of 2 running syncs ends',
    })
    expect(h.events.at(-1)).toMatchObject({ type: 'sync', sourceId: 'c', status: 'running', queued: true })
    expect(h.opened.toSorted()).toEqual(['a', 'b'])

    holdA.release()
    expect((await a).status).toBe('succeeded')
    expect((await c).status).toBe('succeeded')
    expect(h.opened.at(-1)).toBe('c')
    holdB.release()
    expect((await b).status).toBe('succeeded')
  })

  test('a queued sync stopped while it waits never reaches its connector, and the next one takes its place', async () => {
    const h = await openHarness([source('a'), source('b'), source('c')], {}, new SyncLine(1))
    const hold = new Hold()
    h.script('a', hold)
    const a = h.service.sync('a', 'ada')
    await hold.reached
    const b = h.service.sync('b', 'ada')
    const c = h.service.sync('c', 'ada')
    await until(() => h.service.syncProgress('c')?.queued, Boolean)

    expect(await h.service.stopSync('b')).toMatchObject({ status: 'stopped', records: 0 })
    expect(await b).toMatchObject({ status: 'stopped' })
    hold.release()
    await a
    expect((await c).status).toBe('succeeded')
    expect(h.opened).toEqual(['a', 'c'])
    expect(runRows(h, 'b')).toEqual([{ status: 'stopped', started_by: 'ada' }])
  })

  test('a scheduled run that fails before reaching its connector gives its turn back', async () => {
    const h = await openHarness([source('a'), source('b')], {}, new SyncLine(1))
    const records = h.meta.streamRecords
    const leftOut = records.leftOut.bind(records)
    records.leftOut = () => {
      records.leftOut = leftOut
      throw new Error('disk I/O error')
    }

    const failed = await h.service.sync('a', SCHEDULER)
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('disk I/O error') })
    expect(runRows(h, 'a')).toEqual([{ status: 'failed', started_by: SCHEDULER }])
    expect(h.opened).toEqual([])
    expect((await h.service.sync('b', 'ada')).status).toBe('succeeded')
  })

  test.each([
    ['every lookup', 1],
    ['every lookup after the first', 2],
  ])('a connector lookup that throws (%s) leaves no run row running and holds no turn', async (_, from) => {
    const h = await openHarness([source('a'), source('b')], {}, new SyncLine(1))
    let lookups = 0
    h.facts.connector = (def) => {
      if (def.id === 'a' && ++lookups >= from) throw new Error('connectors/ unreadable')
      return BUILT_IN
    }

    await h.service.sync('a', 'ada').catch(() => null)
    expect(runRows(h, 'a').map((row) => row.status)).not.toContain('running')
    expect(h.service.isSyncing('a')).toBe(false)
    expect((await h.service.sync('b', 'ada')).status).toBe('succeeded')
  })

  test('a website sync queued for the browser view keeps its place ahead of a sync asked for later', async () => {
    const h = await openSites([source('site_a'), source('site_b'), source('c')], {}, new SyncLine(1))
    const hold = new Hold()
    h.script('site_a', hold)
    const a = h.service.sync('site_a', 'ada')
    await hold.reached
    const b = h.service.sync('site_b', 'ada')
    await until(() => h.service.syncProgress('site_b')?.queued, Boolean)
    const c = h.service.sync('c', 'ada')
    await until(() => h.service.syncProgress('c')?.queued, Boolean)

    hold.release()
    await Promise.all([a, b, c])
    expect(h.opened).toEqual(['site_a', 'site_b', 'c'])
  })

  test('two workspaces handed one sync line share its maxSyncs', async () => {
    const line = new SyncLine(1)
    const one = await openHarness([source('a')], {}, line)
    const other = await openHarness([source('b')], {}, line)
    const hold = new Hold()
    one.script('a', hold)
    const a = one.service.sync('a', 'ada')
    await hold.reached

    const b = other.service.sync('b', 'ada')
    await until(() => other.service.syncProgress('b')?.queued, Boolean)
    expect(other.service.syncProgress('b')).toMatchObject({
      message: 'Starts when the sync running now ends',
    })
    expect(other.opened).toEqual([])

    hold.release()
    expect((await a).status).toBe('succeeded')
    expect((await b).status).toBe('succeeded')
    expect(other.opened).toEqual(['b'])
  })

  test('a listener that throws at a queued message costs that sync alone: a later website sync still runs', async () => {
    const h = await openSites([source('a'), source('site_b'), source('site_c')], {}, new SyncLine(1))
    const hold = new Hold()
    h.script('a', hold)
    const a = h.service.sync('a', 'ada')
    await hold.reached

    const record = h.events.push.bind(h.events)
    h.events.push = (event) => {
      if (event.type === 'sync' && event.queued) throw new Error('a listener threw')
      return record(event)
    }
    await expect(h.service.sync('site_b', 'ada')).rejects.toThrow('a listener threw')
    h.events.push = record

    hold.release()
    await a
    expect((await h.service.sync('site_c', 'ada')).status).toBe('succeeded')
  })

  test('the scheduler queues due sources by when they fell due, not as the workspace lists them', async () => {
    const due = [source('a_recent'), source('b_old'), source('c_older')]
    const h = await openHarness([...due, source('busy', false)], {}, new SyncLine(1))
    onCleanup(() => setSystemTime())
    const at = (minutes: number) => setSystemTime(new Date(Date.UTC(2026, 10, 7, 0, minutes)))
    at(20)
    await h.service.sync('a_recent', 'ada')
    at(10)
    await h.service.sync('b_old', 'ada')
    at(0)
    await h.service.sync('c_older', 'ada')

    at(180)
    const busy = new Hold()
    h.script('busy', busy)
    const byHand = h.service.sync('busy', 'ada')
    await busy.reached
    const openedBefore = h.opened.length
    expect(await h.service.scheduleTick()).toEqual(['c_older', 'b_old', 'a_recent'])
    for (const { id } of due) await until(() => h.service.syncProgress(id)?.queued, Boolean)

    busy.release()
    await byHand
    await until(
      () => h.opened.length,
      (opened) => opened === openedBefore + due.length,
    )
    expect(h.opened.slice(openedBefore)).toEqual(['c_older', 'b_old', 'a_recent'])
  })
})

describe('a run that fails before reaching its connector', () => {
  test("ends in an error with the sources' secrets masked", async () => {
    const h = await openHarness([source('a')])
    const secret = 'sk-live-held-in-a-source'
    h.mask = async (texts) => texts.map((text) => redact(text, { 'a.token': secret }))
    h.meta.streamRecords.leftOut = () => {
      throw new Error(`disk I/O error near ${secret}`)
    }

    const failed = await h.service.sync('a', SCHEDULER)

    expect(failed.error?.includes(secret)).toBe(false)
    expect(failed).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('disk I/O error near ***'),
    })
  })

  test('ends without its error when masking fails too, saying why', async () => {
    const h = await openHarness([source('a')])
    const secret = 'sk-live-held-in-a-source'
    h.mask = async () => {
      throw new Error("EACCES: permission denied, scandir 'sources'")
    }
    h.meta.streamRecords.leftOut = () => {
      throw new Error(`disk I/O error near ${secret}`)
    }

    const failed = await h.service.sync('a', SCHEDULER)

    expect(failed.error?.includes(secret)).toBe(false)
    expect(failed).toMatchObject({ status: 'failed', error: expect.stringContaining('EACCES') })
    expect(runRows(h, 'a')).toEqual([{ status: 'failed', started_by: SCHEDULER }])
  })
})

describe('a meta write failing while the run is recorded', () => {
  test('finishRun: the run still ends as it went, warns that its record failed and refreshes', async () => {
    const h = await openHarness([source('a')])
    h.meta.syncRuns.finishRun = () => {
      throw new Error('disk I/O error')
    }

    const outcome = await h.service.sync('a', 'ada')

    expect(outcome.status).toBe('succeeded')
    expect(outcome.warnings).toEqual([expect.stringContaining('disk I/O error')])
    expect(h.refreshes).toBe(1)
    expect(h.events.at(-1)).toMatchObject({ type: 'sync', sourceId: 'a', status: 'succeeded' })
    expect(runRows(h, 'a')).toEqual([{ status: 'running', started_by: 'ada' }])
  })

  test.each([
    [
      'saveTrace',
      (h: Harness, fail: () => never) => {
        h.meta.syncRuns.saveTrace = fail
      },
    ],
    [
      'saveSyncedConnector',
      (h: Harness, fail: () => never) => {
        h.meta.sourceRuntime.saveSyncedConnector = fail
      },
    ],
  ] as const)(
    '%s: the run is still finished, keeping a warning that says what was not saved',
    async (_write, breakWrite) => {
      const h = await openHarness([source('a')])
      breakWrite(h, () => {
        throw new Error('disk I/O error')
      })

      const outcome = await h.service.sync('a', 'ada')

      expect(outcome.status).toBe('succeeded')
      const warning = expect.stringContaining('disk I/O error')
      expect(outcome.warnings).toEqual([warning])
      expect(await h.service.lastFinishedRun('a')).toMatchObject({ status: 'succeeded', warnings: [warning] })
      expect(h.refreshes).toBe(1)
    },
  )

  test('saveSourceRuntime: a failed stall count still leaves the run recorded and the sync resolved', async () => {
    const h = await openHarness([source('a')], { stallAfterMs: 50, checkEveryMs: 10 })
    h.script('a', { starting: new Hold() })
    h.meta.sourceRuntime.save = () => {
      throw new Error('disk I/O error')
    }

    expect((await h.service.sync('a', 'ada')).status).toBe('stalled')
    expect(runRows(h, 'a')).toEqual([{ status: 'stalled', started_by: 'ada' }])
  })
})

describe('stopping', () => {
  test('a stop asked before the run had its turn stops it before it reaches its connector', async () => {
    const h = await openHarness([source('a')])
    const run = h.service.sync('a', 'ada')
    const stopped = h.service.stopSync('a')
    const again = h.service.stopSync('a')

    const outcome = await stopped
    expect(outcome).toMatchObject({ status: 'stopped', records: 0, changedTables: [] })
    expect(await run).toBe(outcome!)
    expect(await again).toBe(outcome)
    expect(h.service.isSyncing('a')).toBe(false)
    expect(runRows(h, 'a')).toEqual([{ status: 'stopped', started_by: 'ada' }])
    expect(h.opened).toEqual([])
  })

  test('a run stopped before it started keeps showing "Stopping…"', async () => {
    const h = await openHarness([source('a')])
    void h.service.sync('a', 'ada')
    await h.service.stopSync('a')
    const running = h.events.filter((event) => event.type === 'sync' && event.status === 'running')
    expect(running.at(-1)).toMatchObject({ message: 'Stopping…' })
  })
})

async function endRun(h: Harness, sourceId: string, ending: Exclude<SyncStatus, 'stalled'>) {
  if (ending === 'succeeded') return h.service.sync(sourceId, 'ada')
  if (ending === 'failed' || ending === 'partial') {
    h.script(sourceId, ending === 'failed' ? 'fail' : 'partial')
    return h.service.sync(sourceId, 'ada')
  }
  const hold = new Hold()
  h.script(sourceId, hold)
  const run = h.service.sync(sourceId, 'ada')
  await hold.reached
  if (ending === 'stopped') return h.service.stopSync(sourceId)
  await h.service.close()
  return run
}

describe('a partial run', () => {
  test('is stored with its error and announced naming the stream that failed', async () => {
    const h = await openHarness([source('a', false)])
    h.script('a', 'partial')
    expect(await h.service.sync('a', 'ada')).toMatchObject({
      status: 'partial',
      error: 'events failed: connection reset',
      records: 2,
    })

    const [run] = h.meta.syncRuns.latestRuns()
    expect(run).toMatchObject({ status: 'partial', error: 'events failed: connection reset', records: 2 })
    const ended = h.events.findLast((event) => event.type === 'sync' && event.status === 'partial')
    expect(ended).toMatchObject({
      message: 'events failed: connection reset; the others synced, 2 records read, 1 table(s) changed',
    })
  })
})

describe("a source's status", () => {
  async function placedTables(h: Harness, connector: ConnectorFacts) {
    h.facts.connector = () => connector
    const [status] = await h.service.statuses()
    return (status?.tables ?? []).map((table) => `${table.name} ${table.stream ?? '-'}`)
  }

  test("carries its state, its connector's name and origin, and the connector and version it last synced with", async () => {
    const h = await openHarness([source('a', false)])
    h.facts.connector = () => ({ ...BUILT_IN, name: 'Scripted CRM', origin: 'project' })
    expect(await h.service.statuses()).toMatchObject([
      {
        id: 'a',
        state: { kind: 'never_synced' },
        connectorName: 'Scripted CRM',
        connectorOrigin: 'project',
        syncedWith: null,
      },
    ])

    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    const [synced] = await h.service.statuses()
    expect(synced?.state).toEqual({ kind: 'synced', at: synced?.syncedAt ?? null, warned: false })
    expect(synced?.syncedWith).toEqual({ connector: 'scripted', version: '0.0.0' })
  })

  test('says "sign in again" after a run that failed for want of a sign-in, until the next run', async () => {
    const h = await openHarness([source('a', false)])
    h.script('a', 'sign in')
    expect(await h.service.sync('a', 'ada')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining("Scripted isn't signed in"),
    })
    const [signedOut] = await h.service.statuses()
    expect(signedOut?.state).toEqual({ kind: 'sign_in' })

    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    const [synced] = await h.service.statuses()
    expect(synced?.state.kind).toBe('synced')
  })

  test('of a website source with no browser host connected needs the desktop app, and its syncs are refused for the same reason', async () => {
    const h = await openHarness([source('a', false)])
    h.facts.connector = () => ({ ...BUILT_IN, readsWebsite: true })
    const stateOf = async () => (await h.service.statuses())[0]?.state

    expect(await stateOf()).toEqual({ kind: 'needs_desktop_app' })
    const needsApp = 'Scripted reads a website, so it needs the desktop app'
    expect(await h.service.sync('a', 'ada')).toMatchObject({
      status: 'refused',
      error: expect.stringContaining(needsApp),
    })
    await expect(h.service.startSync('a', 'ada')).rejects.toThrow(needsApp)
    expect(runRows(h, 'a')).toEqual([])
    expect(h.opened).toEqual([])

    h.facts.browserHost = true
    expect(await stateOf()).toEqual({ kind: 'never_synced' })
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    expect((await stateOf())?.kind).toBe('synced')
  })

  test("streamsOf gives one source the streams and health the overview gives it, by the connector's facts", async () => {
    const h = await openHarness([source('a', false), source('b', false)])
    h.facts.connector = (def) => ({ ...BUILT_IN, editable: def.id === 'a' })
    h.script('a', 'partial')
    h.script('b', 'partial')
    expect((await h.service.sync('a', 'ada')).status).toBe('partial')
    expect((await h.service.sync('b', 'ada')).status).toBe('partial')

    const [a, b] = await h.service.statuses()
    expect(await h.service.streamsOf(source('a', false))).toEqual(a?.streamHealth ?? [])
    expect(await h.service.streamsOf(source('b', false))).toEqual(b?.streamHealth ?? [])
    const summary = (streams: { stream: string; health: string; fixable: boolean }[]) =>
      streams.map(({ stream, health, fixable }) => `${stream} ${health}${fixable ? ', fixable' : ''}`)
    expect(summary(a?.streamHealth ?? [])).toEqual(['events behind, fixable', 'notes fresh'])
    expect(summary(b?.streamHealth ?? [])).toEqual(['events behind', 'notes fresh'])
  })

  test("places the table a first sync landed by the connector's streams while the sync reads the next", async () => {
    const h = await openHarness([source('a', false)])
    const second = new Hold()
    h.script('a', { second })
    const run = h.service.sync('a', 'ada')
    await second.reached

    expect(await placedTables(h, { ...BUILT_IN, streams: ['events', 'notes'] })).toEqual(['a.events events'])
    expect(await placedTables(h, BUILT_IN)).toEqual(['a.events -'])

    second.release()
    expect((await run).status).toBe('succeeded')
    expect(await placedTables(h, BUILT_IN)).toEqual(['a.events events', 'a.notes notes'])
  })

  test('places a table of the stream the running sync is reading, though nothing else names the stream', async () => {
    const h = await openHarness([source('a', false)])
    expect((await h.service.sync('a', 'ada')).changedTables).toEqual(['a.events'])
    h.meta.syncRuns.deleteRuns('a')
    h.meta.sourceRuntime.delete('a')
    expect(await placedTables(h, BUILT_IN)).toEqual(['a.events -'])

    const hold = new Hold()
    h.script('a', hold)
    const run = h.service.sync('a', 'ada')
    await hold.reached
    expect(await placedTables(h, BUILT_IN)).toEqual(['a.events events'])
    hold.release()
    expect((await run).status).toBe('succeeded')
  })

  test("gives each table its stream and its stream's last success, though the sync changed no row", async () => {
    const h = await openHarness([source('a', false)])
    onCleanup(() => setSystemTime())
    setSystemTime(new Date('2026-11-07T10:00:00.000Z'))
    expect((await h.service.sync('a', 'ada')).changedTables).toEqual(['a.events'])
    setSystemTime(new Date('2026-11-07T11:00:00.000Z'))
    expect((await h.service.sync('a', 'ada')).changedTables).toEqual([])

    const [status] = await h.service.statuses()
    expect(status?.tables).toEqual([
      {
        name: 'a.events',
        revision: 1,
        rows: 2,
        changedAt: '2026-11-07T10:00:00.000Z',
        stream: 'events',
        updatedAt: '2026-11-07T11:00:00.000Z',
      },
    ])
    expect(status?.streamHealth).toEqual([{ stream: 'events', health: 'fresh', fixable: false }])
  })
})

describe('a held-out stream', () => {
  async function lastRunStreams(h: Harness, sourceId: string) {
    const run = await h.service.lastFinishedRun(sourceId)
    return (run?.streams ?? []).map((stream) => `${stream.stream} ${stream.status}`)
  }

  test('is left out of a scheduled sync and read by Sync now; a success brings it back', async () => {
    const h = await openHarness([source('a')])
    h.script('a', 'needs repair', 'needs repair', 'needs repair', 'both', 'both')

    expect((await h.service.sync('a', SCHEDULER)).status).toBe('partial')
    expect((await h.service.sync('a', SCHEDULER)).status).toBe('succeeded')
    expect(await lastRunStreams(h, 'a')).toEqual(['notes succeeded'])
    const [held] = await h.service.statuses()
    expect(held?.streamHealth.map(({ stream, health }) => `${stream} ${health}`)).toEqual([
      'notes fresh',
      'events needs_you',
    ])

    expect((await h.service.sync('a', 'ada')).status).toBe('partial')
    expect(await lastRunStreams(h, 'a')).toEqual(['events failed', 'notes succeeded'])
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    expect(await lastRunStreams(h, 'a')).toEqual(['events succeeded', 'notes succeeded'])

    expect((await h.service.sync('a', SCHEDULER)).status).toBe('succeeded')
    expect(await lastRunStreams(h, 'a')).toEqual(['events succeeded', 'notes succeeded'])
  })

  test('takes the streams read under it out of a scheduled sync with it, until Sync now reads them', async () => {
    const h = await openHarness([source('a')])
    h.script('a', 'needs repair, child skipped', 'both', 'both')
    onCleanup(() => setSystemTime())
    const hour = (n: number) => setSystemTime(new Date(Date.UTC(2026, 10, 7, n)))

    hour(1)
    expect((await h.service.sync('a', SCHEDULER)).status).toBe('failed')
    expect(await lastRunStreams(h, 'a')).toEqual(['events failed', 'notes skipped'])
    hour(2)
    await h.service.sync('a', SCHEDULER)
    expect(await lastRunStreams(h, 'a')).toEqual([])
    const [held] = await h.service.statuses()
    expect(held?.streamHealth.map(({ stream, health }) => `${stream} ${health}`)).toEqual([
      'events needs_you',
      'notes needs_you',
    ])

    hour(3)
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    expect(await lastRunStreams(h, 'a')).toEqual(['events succeeded', 'notes succeeded'])
  })
})

describe('run notes', () => {
  const distinct = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`)
  const first50 = distinct.slice(0, 50)

  test('a run keeps the first 50 distinct lines its connector logged, collapsing repeats while counting every line past the cap toward the engine-log remainder', async () => {
    const h = await openHarness([source('a', false)])
    h.script('a', { lines: [...first50, 'line 1', ...distinct.slice(50), 'line 60'] })
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')

    const [run] = h.meta.syncRuns.latestRuns()
    expect(run!.notes).toEqual([...first50, '… and 11 more lines in the engine log'])
    expect(run!.warnings).toBeNull()
    expect(run!.streams).toEqual([
      { stream: 'events', status: 'succeeded', records: 2, pages: 1, seconds: expect.any(Number) },
    ])
  })

  test("a running sync's progress carries its notes so far", async () => {
    const h = await openHarness([source('a', false)])
    const hold = new Hold()
    h.script('a', { lines: ['line 1', 'line 1', 'line 2'], hold })
    const run = h.service.sync('a', 'ada')
    await hold.reached

    expect(h.service.syncProgress('a')).toMatchObject({
      stream: 'events',
      pages: 0,
      notes: ['line 1', 'line 2'],
    })
    hold.release()
    await run
  })

  test("a running sync's progress events name the stream being read, so a view can mark its table", async () => {
    const h = await openHarness([source('a', false)])
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')

    const syncEvents = h.events.filter((event) => event.type === 'sync')
    const running = syncEvents.filter((event) => event.status === 'running')
    expect(running[0]).toMatchObject({ message: 'Starting' })
    expect(running[0]?.stream).toBeUndefined()
    expect(running.at(-1)).toMatchObject({ message: 'events: 2 records, 1 page', stream: 'events' })
  })

  test("a running sync's progress and its events say which partition the stream is on", async () => {
    const h = await openHarness([source('a', false)], { progressEveryMs: 20 })
    const hold = new Hold()
    h.script('a', { total: 3, hold })
    const run = h.service.sync('a', 'ada')
    await hold.reached

    expect(h.service.syncProgress('a')).toMatchObject({
      stream: 'events',
      partition: { number: 3, total: 3, kind: 'partition' },
    })
    const onLast = (events: EngineEvent[]) =>
      events.some((event) => event.type === 'sync' && event.partition?.number === 3)
    await until(() => h.events, onLast)
    hold.release()
    expect((await run).status).toBe('succeeded')
  })

  test('a run whose streams had nothing to ask the API for ends with a warning saying so', async () => {
    const h = await openHarness([source('a', false)])
    h.script('a', 'empty')
    expect(await h.service.sync('a', 'ada')).toMatchObject({ status: 'succeeded', warnings: [NOTHING_READ] })

    const [run] = h.meta.syncRuns.latestRuns()
    expect(run).toMatchObject({ status: 'succeeded', warnings: [NOTHING_READ] })
    expect(run!.streams).toEqual([
      { stream: 'events', status: 'succeeded', records: 0, pages: 0, seconds: expect.any(Number) },
    ])
    const ended = h.events.findLast((event) => event.type === 'sync' && event.status === 'succeeded')
    expect(ended).toMatchObject({ warnings: [NOTHING_READ] })
  })

  test('a run with nothing to note stores none', async () => {
    const h = await openHarness([source('a', false)])
    await h.service.sync('a', 'ada')

    const [run] = h.meta.syncRuns.latestRuns()
    expect(run).toMatchObject({ status: 'succeeded', notes: null, warnings: null })
  })
})

describe('the stall streak', () => {
  test('pauses a scheduled source after limits.pauseAfterStalls stalls in a row, announcing it once', async () => {
    const h = await openHarness([source('a')], { stallAfterMs: 40, checkEveryMs: 5, pauseAfterStalls: 2 })
    h.script('a', { starting: new Hold() }, { starting: new Hold() }, { starting: new Hold() })

    expect((await h.service.sync('a', 'ada')).status).toBe('stalled')
    expect(runtimeOf(h, 'a')).toEqual({ sourceId: 'a', consecutiveStalls: 1, schedulePaused: false })
    expect(scheduleEvents(h)).toEqual([])

    expect((await h.service.sync('a', 'ada')).status).toBe('stalled')
    expect(runtimeOf(h, 'a')).toEqual({ sourceId: 'a', consecutiveStalls: 2, schedulePaused: true })
    expect(scheduleEvents(h)).toEqual([
      {
        type: 'schedule',
        sourceId: 'a',
        paused: true,
        message: 'Paused the schedule after 2 stalled syncs in a row. Sync it by hand to resume.',
      },
    ])

    expect((await h.service.sync('a', 'ada')).status).toBe('stalled')
    expect(runtimeOf(h, 'a')).toEqual({ sourceId: 'a', consecutiveStalls: 3, schedulePaused: true })
    expect(scheduleEvents(h)).toHaveLength(1)
  })

  test('a source without a schedule counts its stalls but has nothing to pause', async () => {
    const h = await openHarness([source('a', false)], {
      stallAfterMs: 40,
      checkEveryMs: 5,
      pauseAfterStalls: 2,
    })
    h.script('a', { starting: new Hold() }, { starting: new Hold() })
    expect((await h.service.sync('a', 'ada')).status).toBe('stalled')
    expect((await h.service.sync('a', 'ada')).status).toBe('stalled')
    expect(runtimeOf(h, 'a')).toEqual({ sourceId: 'a', consecutiveStalls: 2, schedulePaused: false })
    expect(scheduleEvents(h)).toEqual([])
  })

  const endings: { ending: Exclude<SyncStatus, 'stalled'>; streak: number }[] = [
    { ending: 'succeeded', streak: 0 },
    { ending: 'partial', streak: 0 },
    { ending: 'failed', streak: 0 },
    { ending: 'stopped', streak: 0 },
    { ending: 'interrupted', streak: 1 },
  ]
  for (const { ending, streak } of endings) {
    test(`a run that ends ${ending} leaves a streak of one at ${streak}`, async () => {
      const h = await openHarness([source('a')])
      h.meta.sourceRuntime.save({ sourceId: 'a', consecutiveStalls: 1, schedulePaused: false })
      const outcome = await endRun(h, 'a', ending)
      expect(outcome?.status).toBe(ending)
      expect(runtimeOf(h, 'a')).toEqual({
        sourceId: 'a',
        consecutiveStalls: streak,
        schedulePaused: false,
      })
    })
  }
})

describe('the scheduler tick', () => {
  test('starts the due sources once, skipping running, paused, unscheduled and recent ones', async () => {
    const h = await openHarness([
      source('due'),
      source('manual', false),
      source('paused'),
      source('recent'),
      source('running'),
    ])
    h.meta.sourceRuntime.save({ sourceId: 'paused', consecutiveStalls: 3, schedulePaused: true })
    expect((await h.service.sync('recent', 'ada')).status).toBe('succeeded')
    const running = new Hold()
    h.script('running', running)
    const byHand = h.service.sync('running', 'ada')
    await running.reached
    const due = new Hold()
    h.script('due', due)

    expect(await h.service.scheduleTick()).toEqual(['due'])
    await due.reached
    expect(await h.service.scheduleTick()).toEqual([])
    expect(h.opened).toEqual(['recent', 'running', 'due'])

    due.release()
    running.release()
    expect((await h.service.sync('due', 'ada')).status).toBe('succeeded')
    expect((await byHand).status).toBe('succeeded')
    expect(runRows(h, 'due')).toEqual([{ status: 'succeeded', started_by: SCHEDULER }])
    expect(await h.service.scheduleTick()).toEqual([])
    expect(h.opened).toHaveLength(3)
  })

  test('a run ending while a tick reads the sources is not started again', async () => {
    const h = await openHarness([source('a')])
    const hold = new Hold()
    h.script('a', hold)
    const run = h.service.sync('a', 'ada')
    await hold.reached

    const listing = h.workspace.holdNextListing()
    const tick = h.service.scheduleTick()
    await listing.reached
    hold.release()
    expect((await run).status).toBe('succeeded')
    listing.release()

    expect(await tick).toEqual([])
    expect(h.opened).toEqual(['a'])
  })

  test("a scheduled sync that can't read its connector is logged, not left as an unhandled rejection, and the next due source still starts", async () => {
    const h = await openHarness([source('broken'), source('due')])
    h.facts.connector = (def) => {
      if (def.id === 'broken') throw new Error("Couldn't list a project folder: EACCES")
      return BUILT_IN
    }

    expect(await h.service.scheduleTick()).toEqual(['broken', 'due'])
    expect((await h.service.sync('due', 'ada')).status).toBe('succeeded')

    expect(h.serviceLogLines).toContain("[broken] sync: Couldn't list a project folder: EACCES")
    expect(h.opened).toEqual(['due'])
  })
})

describe('holding a source stopped', () => {
  test('two holds of one source at once: no sync starts until the second ends', async () => {
    const h = await openHarness([source('a')])
    const first = Promise.withResolvers<void>()
    const second = Promise.withResolvers<void>()
    const firstHold = h.service.whileStopped('a', () => first.promise)
    const secondHold = h.service.whileStopped('a', () => second.promise)

    first.resolve()
    await firstHold
    expect((await h.service.sync('a', 'ada')).status).toBe('stopped')
    expect(h.opened).toEqual([])

    second.resolve()
    await secondHold
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
  })

  test('a scheduled run the hold stopped starts again once the hold ends', async () => {
    const h = await openHarness([source('a')])
    const hold = new Hold()
    h.script('a', hold)
    const scheduled = h.service.sync('a', SCHEDULER)
    await hold.reached

    await h.service.whileStopped('a', async () => {
      expect((await scheduled).status).toBe('stopped')
    })
    const rows = await until(
      () => runRows(h, 'a'),
      (all) => all.length === 2 && all[1]!.status !== 'running',
    )
    expect(rows).toEqual([
      { status: 'stopped', started_by: SCHEDULER },
      { status: 'succeeded', started_by: SCHEDULER },
    ])
  })

  test('Sync now during the hold starts once the hold ends, for whoever asked first, though the held work failed', async () => {
    const h = await openHarness([source('a')])
    const work = Promise.withResolvers<void>()
    const held = h.service.whileStopped('a', () => work.promise)

    expect(await h.service.startSync('a', 'ada')).toEqual({ started: true })
    expect(await h.service.startSync('a', 'bob')).toEqual({ started: true })
    expect(h.opened).toEqual([])
    work.reject(new Error('the save failed'))
    await expect(held).rejects.toThrow('the save failed')

    const rows = await until(
      () => runRows(h, 'a'),
      (all) => all.length === 1 && all[0]!.status !== 'running',
    )
    expect(rows).toEqual([{ status: 'succeeded', started_by: 'ada' }])
    expect(h.opened).toEqual(['a'])
  })

  test('the scheduler tick starts no held source, nor lists it as started', async () => {
    const h = await openHarness([source('a')])
    const work = Promise.withResolvers<void>()
    const held = h.service.whileStopped('a', () => work.promise)

    expect(await h.service.scheduleTick()).toEqual([])
    work.resolve()
    await held
    expect(await h.service.scheduleTick()).toEqual(['a'])
  })
})

describe('forgetting a source', () => {
  test('mid-run stops the run, and every caller gets that outcome; nothing of the source remains', async () => {
    const h = await openHarness([source('a')])
    h.meta.sourceRuntime.save({ sourceId: 'a', consecutiveStalls: 2, schedulePaused: true })
    const hold = new Hold()
    h.script('a', hold)
    const run = h.service.sync('a', 'ada')
    await hold.reached

    await h.service.forget('a')
    expect((await run).status).toBe('stopped')
    expect(h.service.isSyncing('a')).toBe(false)
    expect(h.service.syncProgress('a')).toBeNull()
    expect(runtimeOf(h, 'a')).toBeUndefined()
    expect(runRows(h, 'a')).toEqual([])
    expect(h.meta.syncRuns.latestRuns()).toEqual([])
  })

  test('after its runs, or with none, drops its run history and runtime state', async () => {
    const h = await openHarness([source('a'), source('b')])
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    expect((await h.service.sync('b', 'ada')).status).toBe('succeeded')
    h.meta.sourceRuntime.save({ sourceId: 'a', consecutiveStalls: 1, schedulePaused: false })

    await h.service.forget('a')
    await h.service.forget('never-ran')
    expect(runRows(h, 'a')).toEqual([])
    expect(runtimeOf(h, 'a')).toBeUndefined()
    const latest = h.meta.syncRuns.latestRuns()
    expect(latest.map((r) => r.sourceId)).toEqual(['b'])
  })
})

describe('closing', () => {
  test('interrupts running syncs, records them as interrupted and waits for them', async () => {
    const h = await openHarness([source('a'), source('b')])
    const holds = { a: new Hold(), b: new Hold() }
    h.script('a', holds.a)
    h.script('b', holds.b)
    const runs = [h.service.sync('a', 'ada'), h.service.sync('b', SCHEDULER)]
    await Promise.all([holds.a.reached, holds.b.reached])

    await h.service.close()
    expect(h.service.isSyncing('a')).toBe(false)
    expect(h.service.isSyncing('b')).toBe(false)
    const outcomes = await Promise.all(runs)
    expect(outcomes.map((o) => o.status)).toEqual(['interrupted', 'interrupted'])
    expect(runRows(h, 'a')).toEqual([{ status: 'interrupted', started_by: 'ada' }])
    expect(runRows(h, 'b')).toEqual([{ status: 'interrupted', started_by: SCHEDULER }])
    const messages = h.events.filter((e) => e.type === 'sync').map((e) => e.message)
    expect(messages).not.toContain('Stopping…')
  })

  test('stops the scheduler: no tick after it, so a source due again is not started', async () => {
    const h = await openHarness([source('a')])
    expect((await h.service.sync('a', 'ada')).status).toBe('succeeded')
    h.service.startScheduler(20)
    await until(
      () => h.workspace.listings,
      (listings) => listings >= 2,
    )

    await h.service.close()
    const ticks = h.workspace.listings
    h.meta.syncRuns.deleteRuns('a')
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- a quiet period: a scheduler still ticking every 20 ms would list the sources and start it
    await Bun.sleep(150)
    expect(h.workspace.listings).toBe(ticks)
    expect(h.opened).toEqual(['a'])
    expect(h.service.isSyncing('a')).toBe(false)
  })

  test('a tick in flight when the service closes is waited for and starts nothing', async () => {
    const h = await openHarness([source('a')])
    h.script('a', new Hold())
    const listing = h.workspace.holdNextListing()
    h.service.startScheduler(60_000)
    await listing.reached

    let closed = false
    const closing = h.service.close().then(() => {
      closed = true
    })
    await setImmediate()
    expect(closed).toBe(false)
    listing.release()
    await closing
    expect(h.service.isSyncing('a')).toBe(false)
    expect(h.opened).toEqual([])
  })

  test('a queued sync whose turn comes while close() waits for a tick never reaches its connector, and is recorded as interrupted', async () => {
    const h = await openHarness([source('a', false), source('b', false)], {}, new SyncLine(1))
    const hold = new Hold()
    h.script('a', hold)
    const a = h.service.sync('a', 'ada')
    await hold.reached
    const b = h.service.sync('b', 'ada')
    await until(() => h.service.syncProgress('b')?.queued, Boolean)
    const listing = h.workspace.holdNextListing()
    onCleanup(() => listing.release())
    const tick = h.service.scheduleTick()
    await listing.reached

    const closing = h.service.close()
    hold.release()
    expect((await a).status).toBe('succeeded')
    expect((await b).status).toBe('interrupted')
    listing.release()
    await Promise.all([tick, closing])
    expect(h.opened).toEqual(['a'])
    expect(runRows(h, 'b')).toEqual([{ status: 'interrupted', started_by: 'ada' }])
  })

  test('once closing, sync starts nothing and startSync says why', async () => {
    const h = await openHarness([source('a')])
    await h.service.close()
    expect(await h.service.sync('a', 'ada')).toEqual({
      status: 'interrupted',
      records: 0,
      errorRows: 0,
      warnings: [],
      changedTables: [],
    })
    await expect(h.service.startSync('a', 'ada')).rejects.toThrow('shutting down')
    expect(await h.service.scheduleTick()).toEqual([])
    expect(h.opened).toEqual([])
    expect(runRows(h, 'a')).toEqual([])
  })
})
