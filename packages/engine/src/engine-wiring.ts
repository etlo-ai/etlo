import { errorMessage, type Connector } from '@etlo/connector-sdk'
import { type AgentRuntimeSource, AgentTurnRunner } from './agent/agent-turn.ts'
import { AgentRuntimes } from './agent/agent-runtimes.ts'
import { McpRoute } from './agent/mcp-route.ts'
import type { LanguageModelSource } from './agent/model-runtime.ts'
import { agentApiKeys, agentTurnSettings, languageModel, updateAgentSettings } from './agent/providers.ts'
import { TOOL_RESULT_BUDGET } from './agent/sign-ins/answer.ts'
import { type CliOptions, ProviderSignIns } from './agent/sign-ins/provider-sign-ins.ts'
import { AgentTurns } from './agent/turns.ts'
import { BrowserHosts } from './browser/browser-hosts.ts'
import { SiteInspections } from './browser/site-inspection.ts'
import { CommunityClient, type CommunityOptions } from './community/community-client.ts'
import { CommunityPublisher, DEFAULT_COMMUNITY_WORKER_URL } from './community/community-publisher.ts'
import type { ConnectorLauncher } from './connector-process/launcher.ts'
import {
  connectorLimits,
  type ConnectorLimits,
  type ConnectorTestLimits,
  DEFAULT_CONNECTOR_TEST_LIMITS,
} from './connector-process/limits.ts'
import { SubprocessLauncher } from './connector-process/subprocess-launcher.ts'
import type { FileAccess, NetworkAccess } from './connector-side/session-start.ts'
import { HostBinding } from './connectors/host-binding.ts'
import { ConnectorLifecycle } from './connectors/lifecycle.ts'
import { ConnectorRegistry } from './connectors/registry.ts'
import { DashboardRuntime, type SnapshotTaken } from './dashboards/dashboard-runtime.ts'
import { DraftLifecycle } from './dashboards/draft-lifecycle.ts'
import { DashboardLifecycle } from './dashboards/lifecycle.ts'
import { Readers } from './dashboards/readers.ts'
import { TurnValues } from './dashboards/turn-values.ts'
import { maskedSnapshot, type ProjectSnapshot } from './dashboards/value-changes.ts'
import type { DuckDBSettings } from './db/duckdb.ts'
import type { MetaDatabase } from './db/meta/index.ts'
import { Revisions } from './db/revisions.ts'
import { BackgroundCompactor } from './db/warehouse-compaction.ts'
import { ProjectLineage } from './lineage/project-lineage.ts'
import type { Warehouse } from './db/warehouse.ts'
import type { Engine } from './engine.ts'
import { createEngineMasker } from './engine-masking.ts'
import { connectorFacts, openSyncSession } from './engine-sync-session.ts'
import { McpServer } from './mcp/mcp-server.ts'
import { wireMetricsAndRollups } from './engine-wiring-metrics.ts'
import type {
  MetricCatalogPrewarmer,
  MetricLifecycle,
  MetricQueryRunner,
  MetricRollups,
  MetricRollupsLimits,
} from './metrics/index.ts'
import { ModelLifecycle } from './models/lifecycle.ts'
import type { ModelRuntime } from './models/model-runtime.ts'
import { SqlQueryCache } from './query/sql-cache.ts'
import { systemClock, type Clock } from './shared/clock.ts'
import type { FailpointHook } from './shared/failpoints.ts'
import { IdleGcScheduler } from './shared/idle-gc.ts'
import type { Logger } from './shared/log.ts'
import type { MachineTimezone } from './shared/machine-timezone.ts'
import type { MaskSecrets } from './shared/masking.ts'
import type { EngineEvent } from './shared/types.ts'
import { type CleanUpLimits, DEFAULT_CLEAN_UP_LIMITS, SourceLifecycle } from './sources/lifecycle.ts'
import { SourceSignIn } from './sources/sign-in.ts'
import { StartupCatchUp } from './startup/catch-up.ts'
import type { Destination } from './sync/destination.ts'
import type { RunLimits } from './sync/limits.ts'
import { LocalRunner } from './sync/local-runner.ts'
import type { SyncLine } from './sync/sync-line.ts'
import { SyncService } from './sync/sync-service.ts'
import type { History, HistoryFs } from './workspace/history.ts'
import { ProjectClock } from './workspace/project-clock.ts'
import { DirectChanges, type RebuildAfterCommit } from './workspace/project-change.ts'
import type { SecretStore } from './workspace/secrets.ts'
import type { Workspace } from './workspace/workspace.ts'

export interface EngineOptions {
  root: string
  connectors: Connector[]
  launcher?: ConnectorLauncher
  secrets: SecretStore
  log?: Logger
  duckdb?: DuckDBSettings
  agentRuntime?: AgentRuntimeSource
  languageModel?: LanguageModelSource
  cli?: CliOptions
  community?: Pick<CommunityOptions, 'baseUrl' | 'dir'> & {
    workerUrl?: string
    maintainerToken?: string | (() => Promise<string | null>)
  }
  allowPrivateNetwork?: boolean
  fileAccess?: FileAccess
  networkAccess?: NetworkAccess
  statCoalesceMs?: number
  limits?: Partial<RunLimits & ConnectorLimits & ConnectorTestLimits & CleanUpLimits>
  clock?: Clock
  failpoints?: FailpointHook
  machineTimezone?: MachineTimezone
  historyFs?: HistoryFs
  syncLineOfTheProcess: SyncLine
  inMemory?: boolean
  rollups?: MetricRollupsLimits
}

export interface OpenedResources {
  workspace: Workspace
  db: Warehouse
  destination: Destination
  meta: MetaDatabase
  history: History
  log: Logger
  interrupted: string[]
}

export interface EngineParts {
  log: Logger
  projectClock: ProjectClock
  browserHosts: BrowserHosts
  revisions: Revisions
  sqlCache: SqlQueryCache
  lineage: ProjectLineage
  catchUp: StartupCatchUp
  compactor: BackgroundCompactor
  idleGc: IdleGcScheduler
  modelRuntime: ModelRuntime
  dashboardRuntime: DashboardRuntime
  syncs: SyncService
  sources: SourceLifecycle
  sourceSignIn: SourceSignIn
  models: ModelLifecycle
  metrics: MetricLifecycle
  metricQuery: MetricQueryRunner
  catalogPrewarmer: MetricCatalogPrewarmer
  rollups: MetricRollups
  dashboards: DashboardLifecycle
  draftLifecycle: DraftLifecycle
  turns: AgentTurns
  turnValues: TurnValues
  agentTurns: AgentTurnRunner
  mcp: McpRoute
  mcpServer: McpServer
  direct: DirectChanges
  connectors: ConnectorRegistry
  connectorLifecycle: ConnectorLifecycle
  community: CommunityClient | undefined
  publisher: CommunityPublisher | undefined
  binding: HostBinding
  launcher: ConnectorLauncher
  inspections: SiteInspections
  signIns: ProviderSignIns | undefined
  mask: MaskSecrets
  maskAll: MaskSecrets
  maskAllFingerprint: () => Promise<string>
  maskHttpError: (text: string) => Promise<string>
  verifyMaskReadable: () => Promise<void>
  rebuildAfterCommit: RebuildAfterCommit<ProjectSnapshot>
}

const TOOL_CALL_ROOM_CHARS = 2_000

export function wireEngine(
  engine: Engine,
  resources: OpenedResources,
  options: EngineOptions,
  emit: (event: EngineEvent) => void,
): EngineParts {
  const { workspace, db, destination, meta, history, log } = resources
  const clock = options.clock ?? systemClock
  const projectClock = new ProjectClock({ workspace, warehouse: db, clock })
  const browserHosts = new BrowserHosts(meta.partitions, log)
  const inspections = new SiteInspections(TOOL_RESULT_BUDGET - TOOL_CALL_ROOM_CHARS)
  const revisions = new Revisions(db, meta)
  let dashboardRuntime!: DashboardRuntime
  let syncs!: SyncService
  let catalogPrewarmer: MetricCatalogPrewarmer | undefined
  const catchUp = new StartupCatchUp({
    interrupted: resources.interrupted,
    db,
    revisions,
    log,
    refresh: (changedTables, onModelsBuilt) => dashboardRuntime.catchUpRefresh(changedTables, onModelsBuilt),
    clearPendingRecheck: (sourceId) => meta.syncRuns.clearPendingRecheck(sourceId),
    onFinished: () => catalogPrewarmer?.schedule(),
  })
  const isBusy = () => catchUp.isRunning || dashboardRuntime.isBusy || syncs.hasRunningSyncs
  const compactor = new BackgroundCompactor({
    db,
    isBusy,
    log,
    thresholds: options.duckdb?.compaction,
  })
  const idleGc = new IdleGcScheduler({ isBusy })
  const emitWithIdleGc = (event: EngineEvent) => {
    emit(event)
    if (event.type === 'data-changed' || (event.type === 'sync' && event.status !== 'running')) {
      idleGc.schedule()
      catalogPrewarmer?.schedule()
    }
  }
  const { launcher, binding, connectors, connectorLifecycle } = wireConnectors(
    workspace,
    browserHosts,
    options,
    log,
  )
  const { community, publisher } = openCommunity(options)
  const { mask, maskAll, maskAllFingerprint, maskHttpError, verifyMaskReadable } = createEngineMasker({
    workspace,
    connectors,
    binding,
    secrets: options.secrets,
  })
  const readers = new Readers({ workspace, warehouse: db })
  const {
    rollups,
    modelRuntime,
    metrics,
    metricQuery,
    catalogPrewarmer: prewarmer,
  } = wireMetricsAndRollups({
    workspace,
    db,
    meta,
    revisions,
    projectClock,
    readers,
    maskAll,
    maskAllFingerprint,
    catchUp,
    failpoints: options.failpoints,
    log,
    rollupLimits: options.rollups,
    isBusy,
    onCheckpoint: () => {
      compactor.schedule()
      idleGc.schedule()
    },
  })
  catalogPrewarmer = prewarmer
  dashboardRuntime = new DashboardRuntime({
    workspace,
    db,
    meta,
    revisions,
    projectClock,
    models: modelRuntime,
    mask: maskAll,
    emit: emitWithIdleGc,
    catchUp,
    loadMetrics: () => metrics.resolutionContext(),
  })
  const rebuildAfterCommit: RebuildAfterCommit<ProjectSnapshot> = (c) =>
    runAfterCommit(c, () => dashboardRuntime.refresh(), mask, log)
  const { turnValues, turns, signIns, mcp, agentTurns, direct } = wireAgentLayer(
    engine,
    resources,
    dashboardRuntime,
    mask,
    projectClock,
    options,
    emit,
  )
  syncs = new SyncService({
    workspace,
    runner: new LocalRunner({
      destination,
      open: (source, signal) => openSyncSession(connectors, binding, meta, source, signal),
      log,
    }),
    meta,
    revisions,
    warehouse: db,
    state: destination.state,
    limits: options.limits,
    clock,
    failpoints: options.failpoints,
    line: options.syncLineOfTheProcess,
    emit: emitWithIdleGc,
    log,
    refresh: (changedTables) => engine.refresh(changedTables),
    connectorOf: async (source) => connectorFacts(source, await connectors.findEntry(source.connector)),
    browserHostConnected: () => browserHosts.connected,
    mask,
    catchUp: {
      isPending: (sourceId) => catchUp.isPending(sourceId),
      waitFor: (sourceId) => catchUp.waitForSource(sourceId),
    },
    onIdleCheck: () => compactor.schedule(),
  })
  const sources = new SourceLifecycle({
    workspace,
    connectors,
    binding,
    syncs,
    readers,
    sessions: {
      forget: (partition) => browserHosts.forget(partition),
      handOver: async (from, to) => {
        await inspections.closeFor(from)
        await browserHosts.handOver(from, to)
      },
    },
    rebuildAfterCommit,
    cleanUpTimeMs: options.limits?.cleanUpTimeMs ?? DEFAULT_CLEAN_UP_LIMITS.cleanUpTimeMs,
  })
  const sourceSignIn = new SourceSignIn({
    workspace,
    connectors,
    binding,
    onSignedIn: (sourceId) => meta.streamRecords.signedIn(sourceId),
    syncs,
  })
  const models = new ModelLifecycle({
    workspace,
    warehouse: db,
    meta,
    models: modelRuntime,
    readers,
    mask,
    rebuildAfterCommit,
    refreshAfterBuild: (c, statuses) =>
      runAfterCommit(c, () => dashboardRuntime.refreshAfterBuild(statuses), mask, log),
    beforeQuery: () => catchUp.waitForReady(),
  })
  const dashboards = new DashboardLifecycle({
    workspace,
    rebuildAfterCommit: (c) => runAfterCommit(c, () => dashboardRuntime.refreshIfModelsRebuilt(), mask, log),
    beforeQuery: () => catchUp.waitForReady(),
    checkDashboard: (dashboard) => dashboardRuntime.checkDashboard(dashboard),
    widgets: (dashboard) => dashboardRuntime.widgets(dashboard),
    forgetWidgets: (target) => dashboardRuntime.forgetWidgets(target),
    mask: maskAll,
  })
  const draftLifecycle = new DraftLifecycle({
    workspace,
    history,
    runner: {
      buildModels: () => modelRuntime.buildModels(),
      checkDashboard: (dashboard, opts) => dashboardRuntime.checkDashboard(dashboard, opts),
      readDashboard: (dashboard, values, scope) => dashboardRuntime.readDashboard(dashboard, values, scope),
      widgets: (dashboard, values, scope) => dashboardRuntime.widgets(dashboard, values, scope),
      forgetWidgets: (target) => dashboardRuntime.forgetWidgets(target),
    },
    dashboards,
    mask: maskAll,
    emit,
  })
  return {
    log,
    projectClock,
    browserHosts,
    revisions,
    sqlCache: new SqlQueryCache(),
    lineage: new ProjectLineage({ db, workspace, revisions, mask: maskAll }),
    catchUp,
    compactor,
    idleGc,
    modelRuntime,
    dashboardRuntime,
    syncs,
    sources,
    sourceSignIn,
    models,
    metrics,
    metricQuery,
    catalogPrewarmer,
    rollups,
    dashboards,
    draftLifecycle,
    turns,
    turnValues,
    agentTurns,
    mcp,
    mcpServer: new McpServer({
      engine,
      accessTokens: meta.accessTokens,
      clock,
      log: log.scoped('mcp-server'),
    }),
    direct,
    connectors,
    connectorLifecycle,
    community,
    publisher,
    binding,
    launcher,
    inspections,
    signIns,
    mask,
    maskAll,
    maskAllFingerprint,
    maskHttpError,
    verifyMaskReadable,
    rebuildAfterCommit,
  }
}

function wireConnectors(
  workspace: Workspace,
  browserHosts: BrowserHosts,
  options: EngineOptions,
  log: Logger,
) {
  const launcher =
    options.launcher ??
    new SubprocessLauncher({
      limits: connectorLimits(options.limits),
      pidFile: workspace.connectorPidsPath,
    })
  const binding = new HostBinding({
    secrets: options.secrets,
    workspace,
    allowPrivateNetwork: options.allowPrivateNetwork ?? false,
    networkAccess: options.networkAccess ?? 'private',
  })
  const connectors = new ConnectorRegistry({
    builtins: options.connectors,
    launcher,
    workspace,
    log,
    allowPrivateNetwork: options.allowPrivateNetwork,
    fileAccess: options.fileAccess,
    networkAccess: options.networkAccess,
    testTimeMs: options.limits?.testTimeMs ?? DEFAULT_CONNECTOR_TEST_LIMITS.testTimeMs,
    binding,
    browserHosts,
  })
  const connectorLifecycle = new ConnectorLifecycle({ workspace, connectors })
  return { launcher, binding, connectors, connectorLifecycle }
}

function openCommunity(options: EngineOptions) {
  if (!options.community) return { community: undefined, publisher: undefined }
  const community = new CommunityClient({
    ...options.community,
    allowPrivateNetwork: options.allowPrivateNetwork,
  })
  const publisher = new CommunityPublisher({
    workerUrl: options.community.workerUrl ?? DEFAULT_COMMUNITY_WORKER_URL,
    secrets: options.secrets,
    client: community,
    maintainerToken: options.community.maintainerToken,
    allowPrivateNetwork: options.allowPrivateNetwork,
  })
  return { community, publisher }
}

function wireAgentLayer(
  engine: Engine,
  resources: OpenedResources,
  dashboardRuntime: DashboardRuntime,
  mask: MaskSecrets,
  projectClock: ProjectClock,
  options: EngineOptions,
  emit: (event: EngineEvent) => void,
) {
  const { workspace, meta, history, log } = resources
  const turnValues = new TurnValues(
    {
      refreshed: async () => maskedSnapshot(snapshotOrClosingError(await dashboardRuntime.refresh()), mask),
      current: async (before, changedPaths) =>
        maskedSnapshot(snapshotOrClosingError(await dashboardRuntime.snapshot(before, changedPaths)), mask),
      tables: () => dashboardRuntime.tables(),
      modelDefinitions: () => dashboardRuntime.modelDefinitions(),
    },
    {
      dashboards: () => workspace.dashboards(),
      differsFromHead: (paths) => history.differsFromHead(paths),
    },
  )
  const turns = new AgentTurns({
    history,
    chat: meta.chat,
    emit,
    log,
    toolNames: async () => (await import('./agent/agent.ts')).agentToolNames(),
    values: turnValues,
  })
  const signIns = options.cli
    ? openProviderSignIns(engine, workspace, options.secrets, options.cli, log)
    : undefined
  const mcp = new McpRoute({
    tools: async (turn) =>
      (await import('./agent/agent.ts')).toolsFor(engine, turn.principal, {
        draft: turn.draft,
        thread: turn.threadId,
        keepsThemes: turn.keepsThemes,
      }),
  })
  const runtimes = openAgentRuntimes(engine, workspace, options, signIns, log)
  const agentTurns = new AgentTurnRunner({
    turns,
    runtime: options.agentRuntime ?? (() => runtimes.forTurn()),
    tools: async (principal, scope) => (await import('./agent/agent.ts')).toolsFor(engine, principal, scope),
    mcp,
    timezone: () => projectClock.timezone.timezone,
    projectContext: (principal) => engine.projectContext(principal),
    workspaceSnapshot: async (principal) =>
      (await import('./agent/workspace-snapshot.ts')).buildWorkspaceSnapshot(engine, principal, mask),
  })
  const direct = new DirectChanges({ history, emit, held: turns.changes })
  return { turnValues, turns, signIns, mcp, agentTurns, direct }
}

function openProviderSignIns(
  engine: Engine,
  workspace: Workspace,
  secrets: SecretStore,
  cli: CliOptions,
  log: Logger,
) {
  let signIns: ProviderSignIns | undefined
  signIns = new ProviderSignIns({
    ...cli,
    secrets: () => agentApiKeys(secrets),
    use: (runsOn) => updateAgentSettings(workspace, secrets, { runsOn }, signIns),
    log,
    tools: async (principal, scope) =>
      Object.keys((await import('./agent/agent.ts')).toolsFor(engine, principal, scope)),
    instructions: async (context) => (await import('./agent/agent.ts')).agentInstructions(context),
    workspaceRoot: workspace.root,
  })
  return signIns
}

function openAgentRuntimes(
  engine: Engine,
  workspace: Workspace,
  options: EngineOptions,
  signIns: ProviderSignIns | undefined,
  log: Logger,
) {
  const { secrets } = options
  const models = options.languageModel ?? ((saved, keys) => languageModel(secrets, saved, keys))
  return new AgentRuntimes({
    engine,
    settings: () => agentTurnSettings(workspace, signIns),
    languageModel: models,
    apiKeys: () => agentApiKeys(secrets),
    signIns,
    log,
  })
}

async function runAfterCommit(
  committed: string,
  run: () => Promise<SnapshotTaken | null>,
  mask: MaskSecrets,
  log: Logger,
): Promise<ProjectSnapshot | null> {
  try {
    const taken = await run()
    return taken?.kind === 'taken' ? taken.snapshot : null
  } catch (error: unknown) {
    log.error(await rebuildFailure(mask, committed, error))
    return null
  }
}

async function rebuildFailure(mask: MaskSecrets, committed: string, error: unknown) {
  const until = 'They keep their last build until the next sync or project change rebuilds them.'
  try {
    const [masked] = await mask([
      `${committed}, but rebuilding the models and dashboards after it failed (${errorMessage(error)}).`,
    ])
    return `${masked} ${until}`
  } catch {
    return (
      'A change was committed, but rebuilding the models and dashboards after it failed. Neither the change ' +
      `nor the error is shown, because the secrets to hide in them couldn't be read. ${until}`
    )
  }
}

function snapshotOrClosingError(taken: SnapshotTaken): ProjectSnapshot {
  if (taken.kind === 'engine-closing') {
    throw new Error("The engine is closing, so dashboard widgets weren't computed; they run again on startup")
  }
  return taken.snapshot
}

export function thrownListenerLine(event: EngineEvent, error: unknown) {
  const thrown = error instanceof Error ? 'Error' : typeof error
  return `A listener of the engine's events threw (${thrown}) at a "${event.type}" event; the other listeners still heard it.`
}
