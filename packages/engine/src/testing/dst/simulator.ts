import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Connector } from '@etlo/connector-sdk'
import type { DuckDB } from '../../db/duckdb.ts'
import type { MetaDatabase } from '../../db/meta/index.ts'
import type { Engine } from '../../engine.ts'
import {
  FailpointTriggeredError,
  type FailpointContext,
  type FailpointHook,
  type FailpointName,
} from '../../shared/failpoints.ts'
import type { DeleteHandling, WriteMode } from '../../shared/types.ts'
import { VirtualClock } from './clock.ts'
import {
  CLEAN_ATOMIC_FAULTS,
  CLEAN_CUSTOM_FAULTS,
  CustomFaultController,
  createAtomicSourceConnector,
  createCustomMultiModeConnector,
} from './fault-connector.ts'
import { CLEAN_HTTP_FAULTS, ChaosHttpServer } from './fault-server.ts'
import {
  assertSnapshotsIdentical,
  captureWarehouseSnapshot,
  checkAtomicSourceConsistency,
  checkCheckpointMonotonicity,
  checkOracleConservation,
  checkWapGuarantee,
  checkZeroCorruptionAndLeaks,
  readModelSnapshots,
  type CursorTracker,
  type WapBaseline,
} from './invariants.ts'
import { WorldOracle } from './oracle.ts'
import { EventTranscript, PRNG } from './prng.ts'
import { DST_OWNER, openDstEngine } from './runtime.ts'
import { setupChaoticModels, writeChaoticWorkspace } from './simulator-setup.ts'

export interface SeedMetrics {
  seed: number
  passed: boolean
  durationMs: number
  rounds: number
  syncCalls: number
  restarts: number
  dirtyCrashReopens: number
  poisonCycles: number
  resyncs: number
  clockJumps: number
  httpRequests: number
  injected429: number
  injected5xx: number
  injectedDrops: number
  injectedDuplicates: number
  injectedOutOfOrder: number
  customCrashes: number
  customAborts: number
  failpointsFired: number
  error?: string
  invariant?: string
  details?: unknown
  transcript?: string
}

export interface RunSeedOptions {
  seed: number
  rounds: number
}

interface SimState {
  seed: number
  rng: PRNG
  transcript: EventTranscript
  clock: VirtualClock
  oracle: WorldOracle
  ctrl: CustomFaultController
  server: ChaosHttpServer
  root: string
  builtins: Connector[]
  ordersDeleteMode: DeleteHandling
  eventsMode: WriteMode
  tracker: CursorTracker
  engine: Engine
  lastGood: WapBaseline
  poisonedRoundsLeft: number
  syncCalls: number
  restarts: number
  dirtyCrashReopens: number
  poisonCycles: number
  resyncs: number
  clockJumps: number
  failpoints: ChaoticFailpoints
}

const ALL_FAILPOINTS: readonly FailpointName[] = [
  'sync:after-stage-write',
  'sync:before-cursor-save',
  'sync:after-duckdb-commit-before-revision',
  'sync:before-source-state-save',
  'model:after-stage-write',
  'model:after-duckdb-publish-before-revision',
  'model:after-revision-before-meta-save',
]

class ChaoticFailpoints {
  private armed: FailpointName | null = null
  private firedThisArm = false
  firedCount = 0

  constructor(private readonly transcript: EventTranscript) {}

  arm(point: FailpointName | null, round: number) {
    this.armed = point
    this.firedThisArm = false
    if (point) this.transcript.record(round, 'arm_failpoint', { point })
  }

  disarm() {
    this.armed = null
    this.firedThisArm = false
  }

  consumeFired(): FailpointName | null {
    if (!this.firedThisArm) return null
    const fired = this.armed
    this.disarm()
    return fired
  }

  readonly hook: FailpointHook = (point: FailpointName, context: FailpointContext) => {
    if (this.armed !== point || this.firedThisArm) return
    this.firedThisArm = true
    this.firedCount++
    this.transcript.record(-1, 'failpoint_fired', { point, context })
    throw new FailpointTriggeredError(point, context)
  }
}

const SOURCES = ['http_src', 'custom_src', 'atomic_src'] as const
const CUSTOM_STREAMS = ['items_merge_remove', 'items_merge_mark', 'items_append', 'items_history'] as const
const SNAPSHOT_CUSTOM_STREAMS = ['items_merge_remove', 'items_merge_mark', 'items_history'] as const
const CLOCK_JUMPS_MS = [
  -3 * 3_600_000,
  -15 * 86_400_000,
  2 * 3_600_000,
  8 * 86_400_000,
  365 * 86_400_000,
] as const

function configureRoundFaults(state: SimState, round: number) {
  const { rng, server, ctrl, tracker } = state
  const shuffleOrders = rng.bool(0.6)
  const httpFaults = {
    httpErrorProb: rng.bool(0.8) ? 0.45 : 0,
    dropProb: rng.bool(0.5) ? 0.25 : 0,
    injectDuplicates: rng.bool(0.7),
    shuffleOrder: shuffleOrders,
    overlapWindow: rng.bool(0.6),
    maxTransientFailures: rng.int(1, 4),
    crashOnPage: rng.bool(0.45) ? rng.int(1, 3) : undefined,
  }
  server.setFaults(httpFaults)

  const customCrashKind = rng.pick(['none', 'crash_single', 'crash_all', 'abort_mid'] as const)
  const takesBackCustom = rng.bool(0.3)
  const crashTarget = rng.pick([...CUSTOM_STREAMS, 'items_overwrite'])
  ctrl.custom = {
    crashStream:
      customCrashKind === 'crash_all' ? '*' : customCrashKind === 'crash_single' ? crashTarget : undefined,
    checkpointBeforeCrash: rng.bool(0.6),
    resumableCheckpoint: rng.bool(0.5),
    abortStream: customCrashKind === 'abort_mid' ? crashTarget : undefined,
    onAbortTrigger:
      customCrashKind === 'abort_mid'
        ? () => {
            void state.engine.stopSync(DST_OWNER, 'custom_src')
          }
        : undefined,
    injectDuplicates: rng.bool(0.75),
    overlapCursor: rng.bool(0.6),
    injectOutOfOrderTakesBack: takesBackCustom,
  }

  const atomicCrashKind = rng.pick(['none', 'mid_atomic', 'after_cp1'] as const)
  ctrl.atomic = {
    crashMidAtomic: atomicCrashKind === 'mid_atomic',
    crashAfterFirstCheckpoint: atomicCrashKind === 'after_cp1',
  }

  allowLegitimateRegressions(tracker, state.eventsMode, shuffleOrders, takesBackCustom)
  state.transcript.record(round, 'fault_sync_start', {
    httpFaults,
    customCrashKind,
    crashTarget,
    atomicCrashKind,
  })
}

function allowLegitimateRegressions(
  tracker: CursorTracker,
  eventsMode: WriteMode,
  shuffleOrders: boolean,
  takesBackCustom: boolean,
) {
  if (shuffleOrders) {
    tracker.allowRegressionFor.add('http_src.orders')
    tracker.allowRegressionFor.add('http_src.events')
  }
  if (takesBackCustom) {
    for (const s of CUSTOM_STREAMS) tracker.allowRegressionFor.add(`custom_src.${s}`)
  }
  for (const s of SNAPSHOT_CUSTOM_STREAMS) tracker.allowRegressionFor.add(`custom_src.${s}`)
  if (eventsMode === 'overwrite') tracker.allowRegressionFor.add('http_src.events')
}

async function runFaultPhase(state: SimState, round: number) {
  configureRoundFaults(state, round)
  const armPoint = state.rng.bool(0.65) ? state.rng.pick(ALL_FAILPOINTS) : null
  state.failpoints.arm(armPoint, round)
  const faultOutcomes: Record<string, string> = {}
  for (const src of state.rng.shuffle(SOURCES)) {
    state.syncCalls++
    const res = await state.engine.sync(DST_OWNER, src)
    faultOutcomes[src] = res.status
    const fired = state.failpoints.consumeFired()
    if (fired) {
      await restartAfterFailpoint(state, round, fired)
    }
  }
  state.failpoints.disarm()
  state.transcript.record(round, 'fault_sync_done', faultOutcomes)

  await checkPostFaultInvariants(state, `r${round}:post_fault`)
  const curStatuses = await state.engine.modelStatuses(DST_OWNER)
  const ds = curStatuses.find((s) => s.name === 'daily_orders')
  if (ds?.checkStatus === 'passing' && !ds.heldLive && ds.error === null) {
    state.lastGood = await readModelSnapshots(state.engine)
  }
}

async function restartAfterFailpoint(state: SimState, round: number, fired: FailpointName) {
  await state.engine.close()
  state.engine = await openDstEngine({
    root: state.root,
    builtins: state.builtins,
    clock: state.clock,
    failpoints: state.failpoints.hook,
  })
  state.restarts++
  state.transcript.record(round, 'restarted_after_failpoint', { point: fired })
  await checkPostFaultInvariants(state, `r${round}:post_fp(${fired})`)
}

async function checkPostFaultInvariants(state: SimState, context: string) {
  await checkAtomicSourceConsistency(state.engine, context)
  await checkZeroCorruptionAndLeaks(state.engine, context, {
    expectCleanStage: false,
    checkFingerprints: false,
  })
  await checkWapGuarantee(state.engine, DST_OWNER, state.oracle, state.lastGood, context, {
    expectConverged: false,
  })
}

async function maybeRestart(state: SimState, round: number) {
  if (!state.oracle.poisoned && !state.rng.bool(0.65)) return
  const injectDirtyCrash = state.rng.bool(0.35)
  if (injectDirtyCrash) {
    const meta = state.engine['meta'] as MetaDatabase
    const db = state.engine['db'] as DuckDB
    meta.syncRuns.startRun(`dst-crash-${state.seed}-r${round}`, 'http_src', 'dst-owner')
    await db.write(async (conn) => {
      await conn.run('create or replace table models.__stage_daily_orders as select 1 as dummy')
    })
    state.dirtyCrashReopens++
    state.transcript.record(round, 'inject_dirty_crash_state')
  }

  await state.engine.close()
  state.engine = await openDstEngine({
    root: state.root,
    builtins: state.builtins,
    clock: state.clock,
    failpoints: state.failpoints.hook,
  })
  state.restarts++
  state.transcript.record(round, 'engine_restarted', { dirtyCrash: injectDirtyCrash })

  await checkPostFaultInvariants(state, `r${round}:post_restart`)
}

async function runCleanRecovery(state: SimState, round: number) {
  state.failpoints.disarm()
  state.server.setFaults(CLEAN_HTTP_FAULTS)
  state.ctrl.custom = { ...CLEAN_CUSTOM_FAULTS }
  state.ctrl.atomic = { ...CLEAN_ATOMIC_FAULTS }

  if (state.rng.bool(0.18)) {
    const target = state.rng.pick(['http_src', 'custom_src'] as const)
    state.resyncs++
    state.transcript.record(round, 'resync', { source: target })
    const allow =
      target === 'http_src'
        ? ['http_src.orders', 'http_src.events']
        : CUSTOM_STREAMS.map((s) => `custom_src.${s}`)
    for (const key of allow) state.tracker.allowRegressionFor.add(key)
    await state.engine.resync(DST_OWNER, target, 'the source')
    await state.engine.waitForSync(DST_OWNER, target, 30_000)
  }

  if (state.eventsMode === 'overwrite') state.tracker.allowRegressionFor.add('http_src.events')
  for (const s of SNAPSHOT_CUSTOM_STREAMS) state.tracker.allowRegressionFor.add(`custom_src.${s}`)

  for (const src of SOURCES) {
    state.syncCalls++
    const res = await state.engine.sync(DST_OWNER, src)
    if (res.status !== 'succeeded') {
      throw new Error(
        `Clean recovery sync of ${src} failed in round ${round}: status=${res.status} error=${res.error ?? ''}`,
      )
    }
  }
  state.transcript.record(round, 'clean_recovery_done')

  await checkCheckpointMonotonicity(state.engine, state.tracker, `r${round}:clean_recovery`)
  await checkAtomicSourceConsistency(state.engine, `r${round}:clean_recovery`)
  await checkZeroCorruptionAndLeaks(state.engine, `r${round}:clean_recovery`, {
    expectCleanStage: true,
    checkFingerprints: true,
  })
  await checkOracleConservation(
    state.engine,
    state.oracle,
    state.ordersDeleteMode,
    `r${round}:clean_recovery`,
  )
  await checkWapGuarantee(state.engine, DST_OWNER, state.oracle, state.lastGood, `r${round}:clean_recovery`, {
    expectConverged: true,
  })
  if (!state.oracle.poisoned) state.lastGood = await readModelSnapshots(state.engine)
}

async function runIdempotencyCheck(state: SimState, round: number, isLastRound: boolean) {
  if (!isLastRound && !state.rng.bool(0.45)) return
  const beforeSnap = await captureWarehouseSnapshot(state.engine)
  for (const src of SOURCES) {
    state.syncCalls++
    const res = await state.engine.sync(DST_OWNER, src)
    if (res.status !== 'succeeded') {
      throw new Error(`Idempotency sync of ${src} failed in round ${round}: ${res.status} ${res.error ?? ''}`)
    }
  }
  const afterSnap = await captureWarehouseSnapshot(state.engine)
  assertSnapshotsIdentical(beforeSnap, afterSnap, `r${round}:idempotency`)
  await checkZeroCorruptionAndLeaks(state.engine, `r${round}:idempotency`, {
    expectCleanStage: true,
    checkFingerprints: true,
  })
  state.transcript.record(round, 'idempotency_verified')
}

async function runRound(state: SimState, round: number, totalRounds: number) {
  if (state.rng.bool(0.75)) {
    const deltaMs = state.rng.pick(CLOCK_JUMPS_MS)
    const jumped = state.clock.jumpMs(deltaMs)
    state.clockJumps++
    state.transcript.record(round, 'clock_jump', { deltaMs, ...jumped })
  }

  state.transcript.record(round, 'mutate', state.oracle.mutate(state.rng, { allowOutOfOrder: true }))

  if (!state.oracle.poisoned && state.rng.bool(0.45)) {
    state.transcript.record(round, 'inject_poison', state.oracle.injectPoison(state.rng))
    state.poisonedRoundsLeft = state.rng.int(1, 2)
    state.poisonCycles++
  } else if (state.oracle.poisoned) {
    state.poisonedRoundsLeft--
    if (state.poisonedRoundsLeft <= 0) {
      state.transcript.record(round, 'heal_poison', { healed: state.oracle.healPoison(state.rng) })
    }
  }

  await runFaultPhase(state, round)
  await maybeRestart(state, round)
  await runCleanRecovery(state, round)
  await runIdempotencyCheck(state, round, round === totalRounds)
}

async function runFinalHeal(state: SimState, totalRounds: number) {
  if (!state.oracle.poisoned) return
  state.transcript.record(totalRounds + 1, 'final_heal_poison', {
    healed: state.oracle.healPoison(state.rng),
  })
  state.server.setFaults(CLEAN_HTTP_FAULTS)
  state.ctrl.custom = { ...CLEAN_CUSTOM_FAULTS }
  state.ctrl.atomic = { ...CLEAN_ATOMIC_FAULTS }

  state.syncCalls++
  const res = await state.engine.sync(DST_OWNER, 'http_src')
  if (res.status !== 'succeeded') throw new Error(`Final heal sync failed: ${res.status} ${res.error ?? ''}`)

  await checkOracleConservation(state.engine, state.oracle, state.ordersDeleteMode, 'final_heal')
  await checkWapGuarantee(state.engine, DST_OWNER, state.oracle, state.lastGood, 'final_heal', {
    expectConverged: true,
  })
  state.lastGood = await readModelSnapshots(state.engine)

  await state.engine.close()
  state.engine = await openDstEngine({
    root: state.root,
    builtins: state.builtins,
    clock: state.clock,
    failpoints: state.failpoints.hook,
  })
  state.restarts++
  await checkZeroCorruptionAndLeaks(state.engine, 'final_restart', {
    expectCleanStage: true,
    checkFingerprints: true,
  })
  await checkOracleConservation(state.engine, state.oracle, state.ordersDeleteMode, 'final_restart')
  await checkWapGuarantee(state.engine, DST_OWNER, state.oracle, state.lastGood, 'final_restart', {
    expectConverged: true,
  })
}

function buildMetrics(
  state: Pick<
    SimState,
    | 'seed'
    | 'syncCalls'
    | 'restarts'
    | 'dirtyCrashReopens'
    | 'poisonCycles'
    | 'resyncs'
    | 'clockJumps'
    | 'server'
    | 'ctrl'
    | 'transcript'
    | 'failpoints'
  >,
  rounds: number,
  started: number,
  error?: unknown,
): SeedMetrics {
  const base: SeedMetrics = {
    seed: state.seed,
    passed: error === undefined,
    durationMs: Math.round(performance.now() - started),
    rounds,
    syncCalls: state.syncCalls,
    restarts: state.restarts,
    dirtyCrashReopens: state.dirtyCrashReopens,
    poisonCycles: state.poisonCycles,
    resyncs: state.resyncs,
    clockJumps: state.clockJumps,
    httpRequests: state.server.stats.requests,
    injected429: state.server.stats.injected429,
    injected5xx: state.server.stats.injected5xx,
    injectedDrops: state.server.stats.injectedDrops,
    injectedDuplicates: state.server.stats.injectedDuplicates,
    injectedOutOfOrder: state.server.stats.injectedOutOfOrder,
    customCrashes: state.ctrl.crashesThrown,
    customAborts: state.ctrl.abortsTriggered,
    failpointsFired: state.failpoints.firedCount,
  }
  if (error === undefined) return base
  const inv =
    error instanceof Error && 'invariant' in error
      ? String((error as { invariant: unknown }).invariant)
      : undefined
  const details =
    error instanceof Error && 'details' in error ? (error as { details: unknown }).details : undefined
  return {
    ...base,
    error: error instanceof Error ? error.message : String(error),
    invariant: inv,
    details,
    transcript: state.transcript.format(120),
  }
}

export async function runChaoticSeed(opts: RunSeedOptions): Promise<SeedMetrics> {
  const started = performance.now()
  const rng = new PRNG(opts.seed)
  const transcript = new EventTranscript()
  const clock = new VirtualClock('2026-03-01T12:00:00.000Z')
  const oracle = new WorldOracle()
  const ctrl = new CustomFaultController()
  const failpoints = new ChaoticFailpoints(transcript)
  const server = new ChaosHttpServer(oracle, rng, clock)
  const ordersDeleteMode: DeleteHandling = rng.pick(['remove', 'mark'])
  const eventsMode: WriteMode = rng.pick(['merge', 'overwrite'])
  transcript.record(0, 'config', { seed: opts.seed, ordersDeleteMode, eventsMode, rounds: opts.rounds })

  const root = await mkdtemp(join(tmpdir(), `etlo-dst-s${opts.seed}-`))
  const builtins: Connector[] = [
    createCustomMultiModeConnector(oracle, rng, ctrl),
    createAtomicSourceConnector(oracle, ctrl),
  ]

  let state: SimState | undefined
  let engine: Engine | undefined
  try {
    oracle.seedInitial(rng)
    await writeChaoticWorkspace(root, server.baseUrl, ordersDeleteMode, eventsMode)
    engine = await openDstEngine({ root, builtins, clock, failpoints: failpoints.hook })

    let syncCalls = 0
    for (const src of SOURCES) {
      syncCalls++
      const res = await engine.sync(DST_OWNER, src)
      if (res.status !== 'succeeded') {
        throw new Error(`Bootstrap sync of ${src} failed: ${res.status} ${res.error ?? ''}`)
      }
    }
    transcript.record(0, 'bootstrap_synced')
    await setupChaoticModels(engine, ordersDeleteMode)

    const tracker: CursorTracker = { cursors: new Map(), atomicMaxId: 0, allowRegressionFor: new Set() }
    const lastGood = await readModelSnapshots(engine)
    state = {
      seed: opts.seed,
      rng,
      transcript,
      clock,
      oracle,
      ctrl,
      server,
      root,
      builtins,
      ordersDeleteMode,
      eventsMode,
      tracker,
      engine,
      lastGood,
      poisonedRoundsLeft: 0,
      syncCalls,
      restarts: 0,
      dirtyCrashReopens: 0,
      poisonCycles: 0,
      resyncs: 0,
      clockJumps: 0,
      failpoints,
    }

    await checkCheckpointMonotonicity(engine, tracker, 'bootstrap')
    await checkZeroCorruptionAndLeaks(engine, 'bootstrap', {
      expectCleanStage: true,
      checkFingerprints: true,
    })
    await checkAtomicSourceConsistency(engine, 'bootstrap')
    await checkOracleConservation(engine, oracle, ordersDeleteMode, 'bootstrap')
    await checkWapGuarantee(engine, DST_OWNER, oracle, lastGood, 'bootstrap', { expectConverged: true })

    for (let round = 1; round <= opts.rounds; round++) await runRound(state, round, opts.rounds)
    await runFinalHeal(state, opts.rounds)
    return buildMetrics(state, opts.rounds, started)
  } catch (error) {
    const fallback = state ?? {
      seed: opts.seed,
      syncCalls: 0,
      restarts: 0,
      dirtyCrashReopens: 0,
      poisonCycles: 0,
      resyncs: 0,
      clockJumps: 0,
      server,
      ctrl,
      transcript,
      failpoints,
    }
    return buildMetrics(fallback, opts.rounds, started, error)
  } finally {
    await (state?.engine ?? engine)?.close().catch(() => {})
    await server.close().catch(() => {})
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }
}
