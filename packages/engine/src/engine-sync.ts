import { assertPermission, type Principal } from './auth/principal.ts'
import { runnable } from './connectors/registry.ts'
import { EngineConnectorsBase } from './engine-connectors.ts'
import type { SourceDef } from './shared/types.ts'
import type {
  CreateSourceInput,
  DraftInput,
  EditSourceInput,
  FieldOptionsInput,
  SourceHostsInput,
} from './sources/lifecycle.ts'
import { repairMessage, scriptTextOf } from './sync/repair.ts'
import type { ResyncOf } from './sync/resync.ts'
import { SCHEDULER_TICK_MS } from './sync/schedule.ts'
import { syncReport, type SyncReportInput } from './sync/sync-report.ts'
import type { FinishedRun, SyncOutcome, SyncProgress } from './sync/sync-service.ts'
import type { ChangeOptions, Deletion } from './workspace/project-change.ts'

export type DeletionOptions = ChangeOptions & Pick<Deletion, 'readers'>
type SyncReportOptions = Pick<SyncReportInput, 'appVersion'>

const MAX_SYNC_WAIT_MS = 60_000

function waitWithin(promise: Promise<unknown>, ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal?.addEventListener('abort', finish, { once: true })
    if (signal?.aborted) finish()
    void promise.then(finish)
  })
}

export class EngineSyncBase extends EngineConnectorsBase {
  async sourceHosts(principal: Principal, input: SourceHostsInput) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.hosts(connector, input)
  }

  async fieldOptions(principal: Principal, input: FieldOptionsInput, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.options(connector, input, signal)
  }

  async testSource(principal: Principal, input: DraftInput, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.test(connector, input, signal)
  }

  async sourceAccount(principal: Principal, input: DraftInput, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.account(connector, input, signal)
  }

  async sourceTables(principal: Principal, input: DraftInput, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.tables(connector, input, signal)
  }

  async sourceStreams(principal: Principal, input: DraftInput, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.streams(connector, input, signal)
  }

  async sourceReadiness(principal: Principal, input: DraftInput, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    const connector = runnable(await this.connectorOrCommunity(input.connector))
    return this.parts.sources.readiness(connector, input, signal)
  }

  async createSource(
    principal: Principal,
    input: CreateSourceInput,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'manage')
    return this.parts.sources.create(input, { by: principal.subject, changes })
  }

  async sourceSettings(principal: Principal, id: string) {
    assertPermission(principal, 'manage')
    return this.parts.sources.settings(id)
  }

  async editSource(
    principal: Principal,
    id: string,
    input: EditSourceInput,
    { changes = this.direct }: ChangeOptions = {},
  ) {
    assertPermission(principal, 'manage')
    return this.parts.sources.edit(id, input, { by: principal.subject, changes })
  }

  async deleteSource(
    principal: Principal,
    id: string,
    { changes = this.direct, readers }: DeletionOptions = {},
  ) {
    assertPermission(principal, 'manage')
    return this.parts.sources.delete(id, { by: principal.subject, changes, readers })
  }

  async signInSource(principal: Principal, id: string, signal = new AbortController().signal) {
    assertPermission(principal, 'manage')
    return this.parts.sourceSignIn.signIn(id, principal.subject.id, signal)
  }

  async sourceReaders(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    return this.parts.sources.readers(id)
  }

  async sourceList(principal: Principal) {
    assertPermission(principal, 'read')
    return this.workspace.sources()
  }

  async source(principal: Principal, id: string) {
    assertPermission(principal, 'read')
    return this.requireSource(id)
  }

  async sync(principal: Principal, sourceId: string): Promise<SyncOutcome> {
    assertPermission(principal, 'manage')
    return this.syncs.sync(sourceId, principal.subject.id)
  }

  async startSync(principal: Principal, sourceId: string): Promise<{ started: boolean }> {
    assertPermission(principal, 'manage')
    return this.syncs.startSync(sourceId, principal.subject.id)
  }

  async resync(principal: Principal, sourceId: string, of: ResyncOf): Promise<{ streams: string[] }> {
    assertPermission(principal, 'manage')
    return this.syncs.resync(sourceId, of, principal.subject.id)
  }

  async stopSync(principal: Principal, sourceId: string): Promise<SyncOutcome | null> {
    assertPermission(principal, 'manage')
    return this.syncs.stopSync(sourceId)
  }

  async syncHistory(principal: Principal, sourceId: string, limit: number) {
    assertPermission(principal, 'read')
    await this.requireSource(sourceId)
    return this.syncs.finishedRuns(sourceId, limit)
  }

  async syncRun(principal: Principal, sourceId: string, runId: string) {
    assertPermission(principal, 'read')
    await this.requireSource(sourceId)
    const run = await this.syncs.finishedRun(sourceId, runId)
    if (run) return run
    throw new Error(`Source "${sourceId}" has no finished sync "${runId}"; its history lists the ones kept`)
  }

  async syncTrace(principal: Principal, sourceId: string, runId?: string) {
    assertPermission(principal, 'manage')
    await this.requireSource(sourceId)
    return this.syncs.trace(sourceId, runId)
  }

  async syncReport(principal: Principal, sourceId: string, { appVersion }: SyncReportOptions) {
    assertPermission(principal, 'manage')
    const source = await this.requireSource(sourceId)
    const run = await this.syncs.lastFinishedRun(sourceId)
    if (!run) throw new Error(`Source "${sourceId}" has no finished sync to report on`)
    const entry = await this.connectors.findEntry(source.connector)
    const [connector, trace, secrets] = await Promise.all([
      this.reportedConnector(source, run),
      this.syncs.trace(sourceId, run.id),
      this.binding.forMasking(source.id, entry),
    ])
    return syncReport({ connector, appVersion, run, trace, secrets })
  }

  async repairRequest(principal: Principal, sourceId: string, stream: string) {
    assertPermission(principal, 'manage')
    const source = await this.requireSource(sourceId)
    const entry = await this.connectors.findEntry(source.connector)
    const streams = await this.syncs.streamsOf(source)
    const failing = streams.find((candidate) => candidate.stream === stream && candidate.fixable)
    const run = await this.syncs.lastRunFailedIn(sourceId, stream)
    if (!run || failing?.error === undefined) {
      throw new Error(
        `Source "${sourceId}" has nothing in stream "${stream}" for the agent to fix: it isn't failing, it ` +
          "failed for a sign-in (use Sign in), or the agent can't change its connector",
      )
    }
    const [trace, secrets] = await Promise.all([
      this.syncs.trace(sourceId, run.id),
      this.binding.forMasking(source.id, entry),
    ])
    const fixing = { ...failing, error: failing.error }
    const script = scriptTextOf(entry?.spec ?? null, entry?.scripts ?? {}, stream)
    return { message: repairMessage({ source, run, stream: fixing, trace, script, secrets }) }
  }

  private async reportedConnector(source: SourceDef, run: FinishedRun) {
    const opened = run.syncedWith
    if (opened?.connector === source.connector) return { id: opened.connector, version: opened.version }
    const entry = await this.connectors.findEntry(source.connector)
    return { id: source.connector, version: entry?.version ?? 'unknown' }
  }

  private async requireSource(id: string) {
    const source = await this.workspace.source(id)
    if (!source) throw new Error(`Unknown source "${id}"`)
    return source
  }

  isSyncing(principal: Principal, sourceId: string) {
    assertPermission(principal, 'read')
    return this.syncs.isSyncing(sourceId)
  }

  async waitForSync(principal: Principal, sourceId: string, waitMs: number, signal?: AbortSignal) {
    assertPermission(principal, 'read')
    await this.requireSource(sourceId)
    if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > MAX_SYNC_WAIT_MS) {
      throw new Error(`Wait duration must be between 0 and ${MAX_SYNC_WAIT_MS / 1_000} seconds.`)
    }
    if (waitMs === 0 || signal?.aborted) return
    const done = this.syncs.runningDone(sourceId)
    if (!done) return
    await waitWithin(
      done.catch(() => undefined),
      waitMs,
      signal,
    )
  }

  syncProgress(sourceId: string): SyncProgress | null {
    return this.syncs.syncProgress(sourceId)
  }

  async sourceStatuses(principal: Principal) {
    assertPermission(principal, 'read')
    return this.syncs.statuses()
  }

  async sourceStatusesFor(principal: Principal, sourceIds: readonly string[]) {
    assertPermission(principal, 'read')
    return this.syncs.statusesFor(sourceIds)
  }

  startScheduler(intervalMs = SCHEDULER_TICK_MS) {
    this.syncs.startScheduler(intervalMs)
  }

  async tick(principal: Principal) {
    assertPermission(principal, 'manage')
    const started = await this.syncs.scheduleTick()
    return { started }
  }

  async refresh(changedTables?: readonly string[]) {
    await this.dashboardRuntime.refresh(changedTables)
  }

  startCatchUp() {
    void this.parts.catchUp.start()
  }

  async catchUp() {
    return this.parts.catchUp.start()
  }
}
