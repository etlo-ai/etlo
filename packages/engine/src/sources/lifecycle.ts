import {
  type CallContext,
  findOptionField,
  hostName,
  hostNames,
  isSignInNeeded,
  withReadiness,
  type ReplicationNames,
} from '@etlo/connector-sdk'
import type { ConnectorSession } from '../connector-process/launcher.ts'
import {
  secretKeys,
  testSecretsScope,
  type HostBinding,
  type SecretsFrom,
  type SessionAccess,
} from '../connectors/host-binding.ts'
import type { ConnectorToAdd } from '../connectors/lifecycle.ts'
import {
  readsWebsite,
  readsWholeSource,
  streamSummaries,
  testPartition,
  type ConnectorInfo,
  type ConnectorRegistry,
} from '../connectors/registry.ts'
import { buildNewSourceDef, sourceConfig, tablesField, type SourceConfigOptions } from './source-config.ts'
import {
  accountMasked,
  checkMasked,
  namesTaken,
  NOTHING_TO_CLEAN_UP,
  outcomeOf,
  prepareReplicationCleanUp,
  readinessMasked,
  readyMasked,
  replicationNamesOf,
  testMasked,
} from './source-draft.ts'
import {
  addFromCommunityInputSchema,
  approvedIn,
  connectionChanged,
  createSourceInputSchema,
  draftInputSchema,
  editSourceInputSchema,
  fieldOptionsInputSchema,
  newSourceSecrets,
  NOTHING_TO_APPROVE,
  requireSameAccount,
  slugify,
  sourceHostsInputSchema,
  tablesChanged,
  toApprove,
  withdrawsApproval,
  type AddFromCommunityInput,
  type CreateSourceInput,
  type DraftInput,
  type EditSourceInput,
  type FieldOptionsInput,
  type SourceHostsInput,
} from './source-inputs.ts'
import {
  declarativeSpecOf,
  discoverDraftStreams,
  mergedStreamSettings,
  staticDiscoveredStreams,
  type StreamSettingsInput,
} from './source-streams.ts'
import type { SyncService } from '../sync/sync-service.ts'
import type { Reader, Readers } from '../shared/readers.ts'
import type { SourceDef } from '../shared/types.ts'
import type { ChangeContext, Deletion, RebuildAfterCommit } from '../workspace/project-change.ts'
import { validateId, type Workspace } from '../workspace/workspace.ts'

export {
  addFromCommunityInputSchema,
  createSourceInputSchema,
  draftInputSchema,
  editSourceInputSchema,
  fieldOptionsInputSchema,
  sourceHostsInputSchema,
  type AddFromCommunityInput,
  type CreateSourceInput,
  type DraftInput,
  type EditSourceInput,
  type FieldOptionsInput,
  type SourceHostsInput,
  type StreamSettingsInput,
}

const OPTION_LIMIT = 1_000

export interface CleanUpLimits {
  cleanUpTimeMs: number
}

export const DEFAULT_CLEAN_UP_LIMITS: CleanUpLimits = { cleanUpTimeMs: 30_000 }

export interface SourceLifecycleOptions extends CleanUpLimits {
  workspace: Workspace
  connectors: ConnectorRegistry
  binding: HostBinding
  syncs: SyncService
  readers: Readers
  sessions: { forget(sourceId: string): Promise<void>; handOver(from: string, to: string): Promise<void> }
  rebuildAfterCommit: RebuildAfterCommit
}

export class SourceLifecycle {
  private readonly workspace: Workspace
  private readonly connectors: ConnectorRegistry
  private readonly binding: HostBinding
  private readonly syncs: SyncService
  private readonly tableReaders: Readers
  private readonly sessions: SourceLifecycleOptions['sessions']
  private readonly rebuildAfterCommit: RebuildAfterCommit
  private readonly cleanUpTimeMs: number

  constructor(options: SourceLifecycleOptions) {
    this.cleanUpTimeMs = options.cleanUpTimeMs
    this.workspace = options.workspace
    this.connectors = options.connectors
    this.binding = options.binding
    this.syncs = options.syncs
    this.tableReaders = options.readers
    this.sessions = options.sessions
    this.rebuildAfterCommit = options.rebuildAfterCommit
  }

  async hosts(connector: ConnectorInfo, input: SourceHostsInput) {
    const test = await this.testSettings(connector)
    const { config } = sourceConfig(connector.configFields, input.config, test, { draft: true })
    const hosts = await this.binding.sourceHosts(connector, config)
    return {
      hosts: hosts.map((allowed) => ({ ...allowed, name: hostName(allowed) })),
      ...toApprove(connector),
    }
  }

  async options(connector: ConnectorInfo, input: FieldOptionsInput, signal: AbortSignal) {
    const field = findOptionField(connector.configFields, input.field)
    if (!field) throw new Error(`${connector.name} has no setting "${input.field}" with options`)
    const request = { field: input.field, limit: OPTION_LIMIT }
    return this.readDraft(connector, input, signal, (session, ctx) => session.options(ctx, request))
  }

  async account(connector: ConnectorInfo, input: DraftInput, signal: AbortSignal) {
    if (!connector.hasAccount) throw new Error(`${connector.name} declares no account`)
    return this.readDraft(connector, input, signal, async (session, ctx) => {
      const account = await session.account(ctx)
      return { account }
    })
  }

  async test(connector: ConnectorInfo, input: DraftInput, signal: AbortSignal) {
    if (!connector.hasTest) throw new Error(`${connector.name} has no connection test in stages`)
    const access = await this.draftAccess(connector, input)
    const options = { label: `form ${connector.id}`, access, signal }
    return this.connectors.inSession(connector, options, async (session, ctx) => {
      const test = await testMasked(session, ctx)
      if (test.status !== 'passed' || !readsWholeSource(connector, access.config)) return test
      const names = replicationNamesOf(access, input.replicationNames)
      return withReadiness(test, await readinessMasked(session, ctx, names))
    })
  }

  async tables(connector: ConnectorInfo, input: DraftInput, signal: AbortSignal) {
    if (!tablesField(connector.configFields)) throw new Error(`${connector.name} has no tables to pick from`)
    return this.readDraft(connector, input, signal, async (session, ctx) => {
      const tables = await session.tables(ctx)
      return { tables }
    })
  }

  async streams(connector: ConnectorInfo, input: DraftInput, signal: AbortSignal) {
    const spec = declarativeSpecOf(connector)
    const saved = input.source !== undefined ? await this.requireSource(input.source) : undefined
    if (saved && saved.connector !== connector.id) {
      throw new Error(`Source "${saved.id}" uses connector "${saved.connector}", not "${connector.id}"`)
    }
    if (!connector.hasStreamTemplates) {
      return { status: 'loaded' as const, streams: staticDiscoveredStreams(spec, saved?.streams) }
    }
    const landed = saved ? await this.syncs.landedNames(saved.id) : []
    return this.readDraft(
      connector,
      input,
      signal,
      (session, ctx) => discoverDraftStreams(spec, saved, landed, session, ctx),
      { draft: true, structuredLists: 'valid' },
    )
  }

  async readiness(connector: ConnectorInfo, input: DraftInput, signal: AbortSignal) {
    if (!connector.sourceRead) throw new Error(`${connector.name} has no read for the whole source to check`)
    return this.readDraft(connector, input, signal, async (session, ctx, access) => {
      const names = replicationNamesOf(access, input.replicationNames)
      return { ...(await readinessMasked(session, ctx, names)), names }
    })
  }

  async create(input: CreateSourceInput, { by, changes }: ChangeContext, adding?: ConnectorToAdd) {
    const connector = adding ? adding.connector : await this.connectors.get(input.connector)
    const testId = adding?.testFrom ?? connector.id
    const id = await this.newId(input)
    await this.requireOwnNames(id, input.approvedReplication)
    const streams = await this.newStreamSettings(connector, input.streams, adding)
    const access = await this.newSourceAccess(connector, input, {}, testId)
    if (readsWebsite(connector.target)) await this.sessions.handOver(testPartition(testId), id)
    const settings = buildNewSourceDef(id, connector.id, input, access.config, streams)
    const account = await this.checkConnection(connector, id, access)
    const source: SourceDef = account ? { ...settings, account } : settings
    const file = this.workspace.projectFile('sources', id)
    const created = await changes.make({
      paths: adding ? [adding.folder, file] : [file],
      message: adding
        ? `Added source ${source.name} with connector ${connector.name} from the community`
        : `Added source ${source.name}`,
      by,
      run: async () => {
        await adding?.write()
        await this.binding.save(access, id)
        await this.workspace.saveSource(source)
        return source
      },
    })
    this.syncs.syncUnawaited(id, by.id)
    return created
  }

  async settings(id: string) {
    const source = await this.requireSource(id)
    const connector = await this.connectors.entry(source.connector)
    const credentials = await this.binding.saved(source.id, connector)
    const summaries =
      connector.spec && connector.facts
        ? streamSummaries(connector.spec, connector.facts, connector.scriptProblems)
        : null
    const streams =
      summaries?.map((stream) => ({
        ...stream,
        enabled: source.streams?.[stream.name]?.enabled !== false,
      })) ?? null
    const approvals = connector.info ? toApprove(connector.info) : NOTHING_TO_APPROVE
    return { config: source.config, credentials, streams, toApprove: approvals }
  }

  async edit(id: string, input: EditSourceInput, { by, changes }: ChangeContext) {
    const source = await this.requireSource(id)
    const connector = await this.connectors.get(source.connector)
    const withdrawn = withdrawsApproval(connector, source.config, input.config)
    await this.requireOwnNames(id, input.approvedReplication)
    const access = await this.editAccess(source, connector, input)
    const streams = await this.editedStreamSettings(source, connector, input.streams)
    const { streams: _saved, ...kept } = source
    const settings: SourceDef = {
      ...kept,
      config: access.config,
      ...(input.deletes !== undefined ? { deletes: input.deletes } : {}),
      ...(streams ? { streams } : {}),
    }
    const reconnects = await this.reconnects(source, connector, input, access)
    const account = reconnects ? await this.checkConnection(connector, id, access) : undefined
    if (account) requireSameAccount(source, account)
    const edited = account ? { ...settings, account } : settings
    const save = () =>
      changes.make({
        paths: [this.workspace.projectFile('sources', id)],
        message: `Changed the settings of source ${source.name}`,
        by,
        run: async () => {
          const previous = await this.workspace.source(id)
          await this.workspace.saveSource(edited)
          try {
            await this.binding.save(access, id)
          } catch (error) {
            if (previous) await this.workspace.saveSource(previous).catch(() => {})
            throw error
          }
          return edited
        },
      })
    if (!withdrawn) return { ...(await save()), left: [] }
    const cleanUp = await this.cleanUpOf(connector, source)
    return this.syncs.whileStopped(id, async () => ({ ...(await save()), left: await cleanUp() }))
  }

  async readers(id: string) {
    await this.requireSource(id)
    const tables = await this.tablesOf(id)
    return this.tableReaders.of(tables)
  }

  async delete(id: string, { by, changes, readers }: Deletion) {
    const source = await this.requireSource(id)
    const message = `Removed source ${source.name}`
    const removed = await changes.make({
      paths: [this.workspace.projectFile('sources', id)],
      message,
      by,
      check: () => this.requireConfirmedReaders(id, readers),
      run: () => this.workspace.deleteSource(id),
    })
    await this.syncs.forget(id)
    const connector = await this.connectors.findEntry(source.connector)
    const cleanUp = connector?.info ? await this.cleanUpOf(connector.info, source) : NOTHING_TO_CLEAN_UP
    const left = await cleanUp()
    await this.binding.delete(source.id, connector)
    if (!connector?.info || readsWebsite(connector.info.target)) await this.sessions.forget(id)
    await this.rebuildAfterCommit(message)
    return { ...removed, left }
  }

  private cleanUpOf(connector: ConnectorInfo, source: SourceDef) {
    return prepareReplicationCleanUp({
      connector,
      source,
      binding: this.binding,
      connectors: this.connectors,
      cleanUpTimeMs: this.cleanUpTimeMs,
    })
  }

  private async requireOwnNames(id: string, names: ReplicationNames | undefined) {
    if (!names) return
    for (const other of await this.workspace.sources()) {
      if (other.id === id) continue
      const stored = await this.binding.storedReplicationNames(other.id)
      if (!stored) continue
      const taken = [stored.slot, stored.publication]
      const name = [names.slot, names.publication].find((each) => taken.includes(each))
      if (name !== undefined) throw new Error(namesTaken(name, other.id))
    }
  }

  private async requireSource(id: string) {
    const source = await this.workspace.source(id)
    if (!source) throw new Error(`Unknown source "${id}"`)
    return source
  }

  private async tablesOf(id: string) {
    const tables = await this.syncs.tablesOf(id)
    return tables.map((table) => table.name)
  }

  private async requireConfirmedReaders(id: string, confirmed: Reader[] | undefined) {
    const tables = await this.tablesOf(id)
    await this.tableReaders.requireConfirmed(`${id}'s tables`, tables, confirmed)
  }

  private async reconnects(
    source: SourceDef,
    connector: ConnectorInfo,
    changes: EditSourceInput,
    access: SessionAccess,
  ) {
    if (secretKeys(connector).some((key) => key in changes.config)) return true
    if (Object.keys(changes.acceptedHostKeys ?? {}).length > 0) return true
    if (readsWholeSource(connector, access.config) && !readsWholeSource(connector, source.config)) return true
    if (changes.approvedReplication) return true
    if (tablesChanged(connector, source.config, access.config)) return true
    if (connectionChanged(connector, source.config, access.config)) return true
    const before = await this.binding.confirmedHosts(source.id)
    const now = hostNames(access.hosts)
    return now.length !== before.length || now.some((host) => !before.includes(host))
  }

  private async draftAccess(
    connector: ConnectorInfo,
    input: DraftInput,
    options: SourceConfigOptions = { draft: true },
  ) {
    if (input.source === undefined) return this.newSourceAccess(connector, input, options)
    const source = await this.requireSource(input.source)
    if (source.connector !== connector.id) {
      throw new Error(`Source "${source.id}" uses connector "${source.connector}", not "${connector.id}"`)
    }
    return this.editAccess(source, connector, input, options)
  }

  private async newSourceAccess(
    connector: ConnectorInfo,
    input: Pick<
      CreateSourceInput,
      | 'config'
      | 'confirmedHosts'
      | 'acceptedHostKeys'
      | 'confirmedScriptHosts'
      | 'approvedPosts'
      | 'approvedReplication'
    >,
    options: SourceConfigOptions = {},
    testId = connector.id,
  ) {
    const test = await this.testSettings(connector, testId)
    const resolved = sourceConfig(connector.configFields, input.config, test, options)
    const secrets = newSourceSecrets(resolved.secrets, resolved.fromSaved, testId)
    const confirmedHosts = input.confirmedHosts ?? []
    const approved = approvedIn(input)
    const { acceptedHostKeys, approvedReplication } = input
    return this.binding.access({
      connector,
      config: resolved.config,
      secrets,
      confirmedHosts,
      acceptedHostKeys,
      approved,
      ...(approvedReplication ? { approvedReplication } : {}),
    })
  }

  private async editAccess(
    source: SourceDef,
    connector: ConnectorInfo,
    changes: EditSourceInput,
    options: SourceConfigOptions = {},
  ) {
    const saved = await this.binding.saved(source.id, connector)
    const input = { ...source.config, ...changes.config }
    const resolved = sourceConfig(connector.configFields, input, { config: {}, secrets: saved }, options)
    const secrets: SecretsFrom = {
      kind: 'kept',
      scope: source.id,
      keep: resolved.fromSaved,
      typed: resolved.secrets,
    }
    const confirmedHosts = changes.confirmedHosts ?? []
    const approved = approvedIn(changes)
    const { acceptedHostKeys, approvedReplication } = changes
    return this.binding.access({
      connector,
      config: resolved.config,
      secrets,
      confirmedHosts,
      acceptedHostKeys,
      approved,
      replicationWithdrawn: withdrawsApproval(connector, source.config, changes.config),
      ...(approvedReplication ? { approvedReplication } : {}),
    })
  }

  private async testSettings(connector: ConnectorInfo, testId = connector.id) {
    const config = await this.workspace.connectorTestConfig(testId)
    const secrets = await this.binding.saved(testSecretsScope(testId), connector)
    return { config, secrets }
  }

  private async newId(input: CreateSourceInput) {
    const sources = await this.workspace.sources()
    const taken = new Set(sources.map((source) => source.id))
    if (input.id !== undefined && taken.has(input.id)) {
      throw new Error(`A source with id "${input.id}" already exists; pick another id`)
    }
    const base = input.id ?? slugify(input.name)
    let id = base
    for (let n = 2; taken.has(id); n++) id = `${base}_${n}`
    validateId(id)
    return id
  }

  private async newStreamSettings(
    connector: ConnectorInfo,
    changes: StreamSettingsInput | undefined,
    adding?: ConnectorToAdd,
  ) {
    if (!changes) return undefined
    const validation = adding ? adding.streamValidation : await this.connectors.streamValidation(connector.id)
    return mergedStreamSettings(validation, connector.name, undefined, changes)
  }

  private async editedStreamSettings(
    source: SourceDef,
    connector: ConnectorInfo,
    changes: StreamSettingsInput | undefined,
  ) {
    if (!changes) return source.streams
    const validation = await this.connectors.streamValidation(connector.id)
    return mergedStreamSettings(validation, connector.name, source.streams, changes)
  }

  private async checkConnection(connector: ConnectorInfo, label: string, access: SessionAccess) {
    if (!connector.hasCheck && !connector.hasAccount) return undefined
    const signal = new AbortController().signal
    const options = { label, access, signal, browserPartition: label }
    if (connector.hasAccount) return this.connectors.inSession(connector, options, accountMasked)
    const check = readsWholeSource(connector, access.config) ? readyMasked(access) : checkMasked
    await this.connectors.inSession(connector, options, check).catch((error: unknown) => {
      if (!isSignInNeeded(error)) throw error
    })
    return undefined
  }

  private async readDraft<Loaded extends object>(
    connector: ConnectorInfo,
    input: DraftInput,
    signal: AbortSignal,
    read: (session: ConnectorSession, ctx: CallContext, access: SessionAccess) => Promise<Loaded>,
    configOptions: SourceConfigOptions = { draft: true },
  ) {
    const access = await this.draftAccess(connector, input, configOptions)
    const options = { label: `form ${connector.id}`, access, signal }
    return this.connectors.inSession(connector, options, (session, ctx) =>
      outcomeOf(ctx, () => read(session, ctx, access)),
    )
  }
}
