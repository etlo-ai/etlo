import { afterAll } from 'bun:test'
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  noDial,
  hostNames,
  normalizeStream,
  type Connector,
  type ConnectorContext,
  type SessionCalls,
  type StreamSchema,
} from '@etlo/connector-sdk'
import { UTC } from '@etlo/calendar'
import { builtInConnectors } from '@etlo/connectors'
import {
  type Authenticator,
  chain,
  type Principal,
  type Role,
  tokenAuthenticator,
} from '../auth/principal.ts'
import { Accounts, type AccountsOptions, type PasswordHashing } from '../auth/accounts.ts'
import type { TrustedProxy } from '../auth/proxy.ts'
import type { ConnectorLauncher, ConnectorSession, SessionPage } from '../connector-process/launcher.ts'
import { SubprocessLauncher } from '../connector-process/subprocess-launcher.ts'
import { sessionFromStart } from '../connector-side/session-from-start.ts'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import type { DuckDB, DuckDBSettings } from '../db/duckdb.ts'
import { SCHEDULER, type MetaDatabase, type StreamRecords } from '../db/meta/index.ts'
import { fingerprintOf } from '../db/revisions.ts'
import { Engine, type EngineOptions } from '../engine.ts'
import { loggerFor, type Level } from '../shared/log.ts'
import { PROJECT_FILE } from '../workspace/project-file.ts'
import { memorySecrets } from './memory-secrets.ts'
import {
  startCommunityFixture,
  type CommunityFixtureOptions,
  type FixtureConnector,
} from './community-fixture.ts'
export type { CommunityFixtureOptions, FixtureConnector } from './community-fixture.ts'
import { Workspace } from '../workspace/workspace.ts'
import { connectorLimits } from '../connector-process/limits.ts'
import { DEFAULT_MAX_SYNCS } from '../sync/limits.ts'
import { SyncLine } from '../sync/sync-line.ts'
import { type ServedWorkspaces, serve } from '../http/server.ts'
import type { StaticSite } from '../http/static.ts'
import { DuckDBDestination } from '../sync/duckdb-destination.ts'
import type { PlannedStream } from '../sync/plan.ts'
import { StreamSync, type StreamRun } from '../sync/stream-sync.ts'
import { FS_IN_THIS_THREAD } from './fs-in-this-thread.ts'
import { allowInconsistentEngine, closeEngineWithAudit } from './consistency.ts'
import {
  cloneDir,
  type CloneableDir,
  type DirSnapshot,
  indexDir,
  snapshotDir,
  stampEmptyGitTemplate,
  stampSnapshot,
} from './git-template.ts'

const cleanups: (() => unknown)[] = []
const open = new Set<Engine>()

export const silentLogger = loggerFor(() => {})

export function principal(role: Role): Principal {
  return { subject: { id: `test-${role}`, name: `Test ${role}` }, role }
}

export const owner = principal('owner')
export const admin = principal('admin')
export const member = principal('member')
export const viewer = principal('viewer')

export const TEST_WAREHOUSE_KEY = 'dGVzdC13YXJlaG91c2Uta2V5LW5vdC1hLXNlY3JldC0wMQ=='

// DuckDB: checking the httpfs extension signature on load adds CPU time to every open.
const TEST_WAREHOUSE: DuckDBSettings = {
  encryptionKey: TEST_WAREHOUSE_KEY,
  checkExtensionSignatures: false,
}

const runFolder = process.env.ETLO_TEST_RUN_FOLDER
const runDeletesTemporaryFolder =
  runFolder !== undefined && (tmpdir() === runFolder || tmpdir().startsWith(`${runFolder}${sep}`))

export async function temporaryFolder(prefix: string) {
  const folder = await mkdtemp(join(tmpdir(), prefix))
  if (!runDeletesTemporaryFolder) onCleanup(() => rm(folder, { recursive: true, force: true }))
  return folder
}

export function onCleanup(fn: () => unknown) {
  cleanups.push(fn)
}

export function cleanup() {
  return undoNewestFirst(cleanups, 'cleanup')
}

async function undoNewestFirst(undos: (() => unknown)[], stage: string) {
  const taken = undos.splice(0).reverse()
  const failures: unknown[] = []
  for (const fn of taken) {
    try {
      await fn()
    } catch (error) {
      failures.push(error)
    }
  }
  if (failures.length === 0) return
  const listed = failures.map(
    (error, index) => `  ${index + 1}. ${error instanceof Error ? error.message : String(error)}`,
  )
  throw new AggregateError(
    failures,
    `${failures.length} of the ${taken.length} things registered to undo at ${stage} failed; the rest still ran, ` +
      'newest first. Whatever a failed one was to close or put back (an engine, a server, a global) may carry ' +
      `into the tests that follow. Fix each, starting with the first, which often causes the rest:\n${listed.join('\n')}`,
  )
}

export const testConnectorEntry =
  process.env.ETLO_TEST_CONNECTOR_BUNDLE || fileURLToPath(new URL('./connector-entry.ts', import.meta.url))

// ADR 0002
export class InProcessLauncher implements ConnectorLauncher {
  constructor(private readonly builtins: Connector[]) {}

  async open(target: LaunchTarget, start: SessionStart, page?: SessionPage): Promise<ConnectorSession> {
    const { calls, end } = endedByClose(await sessionFromStart(target, start, this.builtins, page))
    let closed = false
    return {
      ...calls,
      peakMemory: () => null,
      takesCalls: () => !closed,
      close: async (reason = 'The session closed') => {
        closed = true
        end(reason)
        await page?.close()
      },
    }
  }

  async close() {}
}

function endedByClose<T extends SessionCalls>(session: T) {
  const { promise: ended, reject } = Promise.withResolvers<never>()
  // JS: rejecting a promise with no handler attached triggers an unhandled rejection when close runs with no call in flight.
  ended.catch(() => {})
  const until = <R>(call: Promise<R>) => Promise.race([call, ended])
  async function* untilEnded<M>(read: AsyncIterable<M>) {
    const messages = read[Symbol.asyncIterator]()
    while (true) {
      const next = await until(messages.next())
      if (next.done) return
      yield next.value
    }
  }
  const calls: T = {
    ...session,
    check: (ctx) => until(session.check(ctx)),
    test: (ctx) => until(session.test(ctx)),
    discover: (ctx, request) => until(session.discover(ctx, request)),
    read: (ctx, request) => untilEnded(session.read(ctx, request)),
    readSource: (ctx, request) => untilEnded(session.readSource(ctx, request)),
    options: (ctx, request) => until(session.options(ctx, request)),
    account: (ctx) => until(session.account(ctx)),
    tables: (ctx) => until(session.tables(ctx)),
  }
  const end = (reason: string) => reject(Object.assign(new Error(reason), { name: 'AbortError' }))
  return { calls, end }
}

export function inProcess(connectors: Connector[]) {
  return { connectors, launcher: new InProcessLauncher(connectors) }
}

export async function writeProjectTimezone(root: string, timezone: string) {
  await writeFile(join(root, PROJECT_FILE), `${JSON.stringify({ timezone }, null, 2)}\n`)
}

export interface TestEngineOptions extends Partial<EngineOptions> {
  browserPaceMs?: number
  projectTimezone?: string
  catchUp?: 'await' | 'background' | 'manual'
  subprocess?: boolean
  blank?: boolean
  allowInconsistentState?: boolean
}

function testLauncher(root: string, options: Partial<EngineOptions>, subprocess: boolean): ConnectorLauncher {
  if (options.launcher) return options.launcher
  if (!subprocess) return new InProcessLauncher(options.connectors ?? builtInConnectors)
  return new SubprocessLauncher({
    testEntry: testConnectorEntry,
    limits: connectorLimits(options.limits),
    pidFile: new Workspace(root).connectorPidsPath,
  })
}

async function prepareTestRoot(
  options: Partial<EngineOptions>,
  projectTimezone: string | undefined,
  blank: boolean,
) {
  const root = options.root ?? (await temporaryFolder('etlo-test-'))
  if (options.root === undefined && projectTimezone === undefined && options.machineTimezone === undefined) {
    await stampEmptyGitTemplate(root, !runDeletesTemporaryFolder, blank)
  }
  if (projectTimezone !== undefined) await writeProjectTimezone(root, projectTimezone)
  return root
}

function testWarehouseMode(
  options: Partial<EngineOptions>,
  subprocess: boolean,
  inMemory: boolean | undefined,
) {
  const useMemory =
    inMemory ??
    (options.root === undefined &&
      options.duckdb?.encryptionKey === undefined &&
      options.duckdb?.compaction === undefined &&
      !subprocess)
  return {
    inMemory: useMemory,
    duckdb: useMemory ? options.duckdb : { ...TEST_WAREHOUSE, ...options.duckdb },
  }
}

export async function openTestEngine(opts: TestEngineOptions = {}) {
  const {
    browserPaceMs = 0,
    projectTimezone,
    catchUp = 'await',
    subprocess = false,
    blank = true,
    inMemory,
    allowInconsistentState,
    ...options
  } = opts
  const root = await prepareTestRoot(options, projectTimezone, blank)
  const launcher = testLauncher(root, options, subprocess)
  const engine = await Engine.open({
    connectors: builtInConnectors,
    secrets: memorySecrets(),
    machineTimezone: () => UTC,
    historyFs: FS_IN_THIS_THREAD,
    syncLineOfTheProcess: new SyncLine(DEFAULT_MAX_SYNCS),
    ...options,
    ...testWarehouseMode(options, subprocess, inMemory),
    log: options.log ?? silentLogger,
    launcher: pacedLauncher(launcher, browserPaceMs),
    root,
  })
  open.add(engine)
  allowInconsistentEngine(engine, allowInconsistentState)
  onCleanup(() => closeTestEngine(engine))
  if (catchUp === 'background') engine.startCatchUp()
  else if (catchUp === 'await') await engine.catchUp()
  return engine
}

function pacedLauncher(launcher: ConnectorLauncher, paceMs: number): ConnectorLauncher {
  return {
    open: (target, start, page) => launcher.open(withPace(target, paceMs), start, page),
    close: () => launcher.close(),
  }
}

function withPace(target: LaunchTarget, paceMs: number): LaunchTarget {
  if (target.kind !== 'declarative' || target.spec.transport !== 'browser') return target
  const browser = { ...target.spec.browser, delayMs: paceMs }
  return { ...target, spec: { ...target.spec, browser } }
}

export async function communityCacheDir() {
  return temporaryFolder('etlo-community-cache-')
}

export async function communityFixture(specs: FixtureConnector[], options: CommunityFixtureOptions = {}) {
  return startCommunityFixture(specs, options, onCleanup)
}

export function recordingLogger() {
  const lines: { level: Level; message: string }[] = []
  const log = loggerFor((level, message) => lines.push({ level, message }))
  return { log, lines }
}

export async function saveSourceSecrets(engine: Engine, sourceId: string, secrets: Record<string, string>) {
  const source = await workspaceOf(engine).source(sourceId)
  if (!source) throw new Error(`Write source "${sourceId}" before saving its secrets`)
  const connector = await registryOf(engine).get(source.connector)
  const binding = engine['binding']
  const reached = await binding.sourceHosts(connector, source.config)
  const access = await binding.access({
    connector,
    config: source.config,
    secrets: { kind: 'entered', typed: secrets },
    confirmedHosts: hostNames(reached),
  })
  await binding.save(access, sourceId)
}

export const duckdbOf = (engine: Engine) => engine['db'] as DuckDB

export const workspaceOf = (engine: Engine) => engine['workspace']

export const registryOf = (engine: Engine) => engine['connectors']

export const historyOf = (engine: Engine) => engine['history']

export const metaOf = (engine: Engine): MetaDatabase => engine['meta']

export const streamRecordsOf = (engine: Engine) => metaOf(engine).streamRecords

export function holdOut(engine: Engine, sourceId: string, stream: string) {
  const { syncRuns } = metaOf(engine)
  const runId = `held-out-${sourceId}-${stream}-${randomUUID()}`
  const error = `${stream} needs repair: it read no rows, where its last successful sync read some`
  syncRuns.startRun(runId, sourceId, SCHEDULER)
  syncRuns.finishRun(runId, sourceId, {
    status: 'failed',
    error,
    failure: 'repair',
    records: 0,
    changedTables: [],
    warnings: null,
    notes: null,
    streams: [{ stream, status: 'failed', error, failure: 'repair', records: 0, pages: 0, seconds: 0 }],
    changeNotes: null,
    syncedWith: null,
    peakMemoryBytes: null,
  })
}

export function heldOut(streamRecords: Pick<StreamRecords, 'of'>) {
  return streamRecords
    .of()
    .filter((record) => record.heldOut)
    .map((record) => `${record.sourceId}.${record.stream}`)
}

export async function fingerprints(engine: Engine, schema: string, table: string) {
  const recorded = metaOf(engine).tables.tableFingerprint(`${schema}.${table}`)
  const current = await duckdbOf(engine).fingerprint(schema, table)
  return { recorded, current: fingerprintOf(current) }
}

export function connectorContext(): ConnectorContext {
  return {
    config: {},
    secrets: {},
    fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
}

// Bun: bun test times out at 5,000 ms by default, so until fails at 4,000 ms to report the last value read.
export async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean, ms = 4_000) {
  const deadline = performance.now() + ms
  for (;;) {
    const value = await read()
    if (done(value)) return value
    if (performance.now() >= deadline) {
      throw new Error(`Still waiting after ${ms} ms for ${done.toString()}; last read ${Bun.inspect(value)}`)
    }
    await Bun.sleep(10)
  }
}

export const hangUntilStopped = (ctx: ConnectorContext) =>
  new Promise<never>((_, reject) =>
    ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }),
  )

export function testStreamSync(
  engine: Engine,
  entry: Omit<PlannedStream, 'layout' | 'deletes'> & {
    layout?: PlannedStream['layout']
    deletes?: PlannedStream['deletes']
  },
  run: Partial<StreamRun> & { connector: Connector },
) {
  const planned: PlannedStream = {
    layout: normalizeStream(entry.stream as StreamSchema),
    deletes: 'mark',
    ...entry,
  }
  return new StreamSync(
    {
      destination: new DuckDBDestination(duckdbOf(engine)),
      source: { id: 'test', name: 'Test', connector: run.connector.id, config: {} },
      ctx: connectorContext(),
      progress: () => {},
      tablesCommitted: async () => {},
      commitLanded: () => {},
      log: silentLogger,
      nowMs: () => performance.now(),
      ...run,
    },
    planned,
  )
}

export async function closeTestEngine(engine: Engine) {
  if (open.delete(engine)) await closeEngineWithAudit(engine)
}

export function onceForAllTests<T>(setUp: () => Promise<T>): () => Promise<T> {
  const undoAfterAll: (() => unknown)[] = []
  let made: Promise<T> | undefined
  afterAll(() => {
    made = undefined
    return undoNewestFirst(undoAfterAll, 'the end of the file (`onceForAllTests`)')
  })
  const make = async () => {
    const registeredBefore = cleanups.length
    try {
      return await setUp()
    } finally {
      undoAfterAll.push(...cleanups.splice(registeredBefore))
    }
  }
  return () => (made ??= make())
}

export async function syncToEnd(engine: Engine, sourceId: string) {
  const outcome = await engine.sync(owner, sourceId)
  if (outcome.status === 'interrupted' && !open.has(engine)) {
    throw new Error(
      `The sync of ${sourceId} was still running when the harness closed its engine: the test ended before ` +
        'the sync did, most likely at its time limit. Give the test a longer limit, or split it so each case ' +
        'runs fewer syncs.',
    )
  }
  return outcome
}

const OPTIONS_A_SYNC_IGNORES = new Set<string>([
  'agentRuntime',
  'languageModel',
  'cli',
  'projectTimezone',
  'historyFs',
  'log',
  'clock',
  'allowPrivateNetwork',
  'allowInconsistentState',
])

type DemoTemplate = { kind: 'clone'; template: CloneableDir } | { kind: 'memory'; snapshot: DirSnapshot }

let demoWorkspaceOfThisWorker: Promise<DemoTemplate> | undefined

export async function demoEngine(options: TestEngineOptions = {}) {
  if (!Object.keys(options).every((key) => OPTIONS_A_SYNC_IGNORES.has(key))) {
    const engine = await openTestEngine({ blank: false, ...options })
    await engine.sync(owner, 'demo')
    return engine
  }
  demoWorkspaceOfThisWorker ??= syncDemoWorkspace().catch((error: unknown) => {
    demoWorkspaceOfThisWorker = undefined
    throw error
  })
  const demo = await demoWorkspaceOfThisWorker
  const root = await temporaryFolder('etlo-test-')
  if (demo.kind === 'clone') await cloneDir(root, demo.template)
  else await stampSnapshot(root, demo.snapshot)
  return openTestEngine({ ...options, root })
}

export async function seedDemoWorkspace(root: string) {
  const engine = await openTestEngine({ root, blank: false })
  await engine.sync(owner, 'demo')
  await closeTestEngine(engine)
}

async function syncDemoWorkspace(): Promise<DemoTemplate> {
  const prebuilt = process.env.ETLO_TEST_DEMO_WORKSPACE
  if (prebuilt) return { kind: 'clone', template: await indexDir(prebuilt) }
  const root = await mkdtemp(join(tmpdir(), 'etlo-demo-'))
  try {
    await seedDemoWorkspace(root)
    return { kind: 'memory', snapshot: await snapshotDir(root) }
  } finally {
    if (!runDeletesTemporaryFolder) await rm(root, { recursive: true, force: true })
  }
}

interface ServeTestOptions {
  token?: string
  authenticator?: Authenticator
  accounts?: Accounts
  trustedProxies?: TrustedProxy[]
  pingEveryMs?: number
  host?: string
  ui?: StaticSite
  dev?: boolean
}

// better-auth: default scrypt password hashing takes ~30 ms per hash.
const TEST_SCRYPT = { N: 16, r: 1, p: 1 }

const cheapPasswordHashing: PasswordHashing = {
  async hash(password) {
    const salt = randomBytes(16).toString('hex')
    return `${salt}:${scryptSync(password, salt, 32, TEST_SCRYPT).toString('hex')}`
  },
  async verify({ hash, password }) {
    const [salt, key] = hash.split(':')
    if (salt === undefined || key === undefined) return false
    const given = scryptSync(password, salt, 32, TEST_SCRYPT)
    const stored = Buffer.from(key, 'hex')
    return stored.length === given.length && timingSafeEqual(stored, given)
  },
}

export async function openTestAccounts(options: Partial<AccountsOptions> = {}) {
  let path = options.path
  if (!path) {
    path = join(await temporaryFolder('etlo-auth-'), 'auth.sqlite')
  }
  const accounts = await Accounts.open({
    secret: 'test-auth-secret-not-a-secret',
    secureCookies: false,
    rateLimit: false,
    passwordHashing: cheapPasswordHashing,
    log: silentLogger,
    ...options,
    path,
  })
  onCleanup(() => accounts.close())
  return accounts
}

export function serveTestEngine(engine: Engine, token = 't', authenticator?: Authenticator) {
  return serveTestWorkspaces(
    { engines: new Map([['local', engine]]), defaultId: 'local' },
    { token, authenticator },
  )
}

export function serveTestWorkspaces(workspaces: ServedWorkspaces, options: ServeTestOptions = {}) {
  const launchToken = tokenAuthenticator(options.token ?? 't', owner.subject)
  const launcher = options.authenticator ?? launchToken
  const auth = options.accounts ? chain(launcher, options.accounts.authenticator) : launcher
  const server = serve(workspaces, {
    port: 0,
    host: options.host,
    authenticator: auth,
    launchToken,
    ui: options.ui,
    dev: options.dev,
    accounts: options.accounts,
    trustedProxies: options.trustedProxies,
    pingEveryMs: options.pingEveryMs,
  })
  onCleanup(() => server.stop(true))
  return server
}

export function anyoneAs(principal: Principal): Authenticator {
  return {
    async authenticate(request) {
      return request.headers.get('authorization') ? principal : null
    },
  }
}
