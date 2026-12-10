import {
  configFieldsOf,
  parentNames,
  parseCommunityId,
  scriptsNamed,
  syncedStreams,
  type CallContext,
  type Connector,
  type ConnectorSpec,
  type SpecFacts,
  type SpecProblem,
  type StreamScripts,
} from '@etlo/connector-sdk'
import { z } from 'zod'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import type { BrowserHosts } from '../browser/browser-hosts.ts'
import type { ConnectorLauncher, ConnectorSession } from '../connector-process/launcher.ts'
import type { FileAccess, NetworkAccess } from '../connector-side/session-start.ts'
import type { Logger } from '../shared/log.ts'
import type { ConnectorOrigin, SourceDef } from '../shared/types.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { allocateLocalId, buildCommunityCopy, isCopyEdited } from './community-update.ts'
import {
  brokenEntry,
  builtinEntry,
  connectorCapabilities,
  ProjectConnectorCache,
  specEntry,
  streamValidationOf,
  type ConnectorEntry,
  type ConnectorInfo,
  type ProjectConnector,
  type ScriptProblems,
  type StreamValidation,
} from './connector-entries.ts'
import {
  ConnectorSessions,
  readsWebsite,
  readsWholeSource,
  runnable,
  testPartition,
  type SessionOptions,
} from './connector-sessions.ts'
import { ConnectorTester, type ConnectorTestRun } from './connector-tester.ts'
import { secretKeysDropped, testSecretsScope, type HostBinding } from './host-binding.ts'
import { streamDetailsByName } from './stream-details.ts'

export const connectorTestSettingsSchema = z.object({
  config: z.record(z.string(), z.unknown()).optional(),
  secrets: z.record(z.string(), z.string()).optional(),
})

type ConnectorTestSettings = z.infer<typeof connectorTestSettingsSchema>

interface AcceptedSpec {
  spec: ConnectorSpec
  facts: SpecFacts
  input: unknown
}

interface AcceptedSave extends AcceptedSpec {
  scripts: StreamScripts
}

const addedFromSchema = z.object({
  connector: z.string(),
  version: z.string(),
  baseHash: z.string().optional(),
})

export type AddedFrom = z.infer<typeof addedFromSchema>

export interface ConnectorCopy extends AcceptedSpec {
  from: AddedFrom
}

export interface CommunitySpec {
  id: string
  version: string
  spec: unknown
}

export interface ConnectorRegistryOptions {
  builtins: Connector[]
  launcher: ConnectorLauncher
  workspace: Workspace
  log: Logger
  allowPrivateNetwork?: boolean
  fileAccess?: FileAccess
  networkAccess?: NetworkAccess
  testTimeMs: number
  binding: HostBinding
  browserHosts: BrowserHosts
}

export {
  readsWebsite,
  readsWholeSource,
  runnable,
  streamValidationOf,
  testPartition,
  type ConnectorEntry,
  type ConnectorInfo,
  type ConnectorTestRun,
  type SessionOptions,
  type StreamValidation,
}

export const streamNamesOf = (spec: ConnectorSpec) => syncedStreams(spec).map((stream) => stream.name)

export function streamSummaries(
  spec: ConnectorSpec,
  facts: SpecFacts,
  scriptProblems: ScriptProblems = new Map(),
) {
  const discovered = new Map(facts.streams.map(({ stream }) => [stream.name, stream]))
  return syncedStreams(spec).flatMap((stream) => {
    const schema = discovered.get(stream.name)
    if (!schema) return []
    const columns = Object.keys(stream.schema.properties).length
    const parent = parentNames(stream)[0] ?? null
    const script = stream.script ?? null
    const problems = scriptProblems.get(stream.name) ?? []
    const { syncMode, primaryKey } = schema
    return [{ name: stream.name, syncMode, primaryKey, columns, parent, script, problems }]
  })
}

export class ConnectorRegistry {
  private readonly builtins: Connector[]
  private readonly workspace: Workspace
  private readonly binding: HostBinding
  private readonly sessions: ConnectorSessions
  private readonly tester: ConnectorTester
  private readonly builtinById: Map<string, ConnectorEntry>
  private readonly parsedProjects = new ProjectConnectorCache()

  constructor(options: ConnectorRegistryOptions) {
    this.builtins = options.builtins
    this.builtinById = new Map(options.builtins.map((b) => [b.id, builtinEntry(b)]))
    this.workspace = options.workspace
    this.binding = options.binding
    this.sessions = new ConnectorSessions(options)
    this.tester = new ConnectorTester({
      binding: options.binding,
      browserHosts: options.browserHosts,
      sessions: this.sessions,
      testTimeMs: options.testTimeMs,
    })
  }

  async entries(): Promise<ConnectorEntry[]> {
    const specs = await this.workspace.connectorSpecs()
    this.parsedProjects.retainOnly(new Set(specs.map((spec) => spec.id)))
    const projects = await Promise.all(specs.map((written) => this.projectEntryFrom(written)))
    return [...this.builtinById.values(), ...projects]
  }

  private async projectEntryFrom(written: { id: string; spec: unknown }): Promise<ConnectorEntry> {
    return this.parsedProjects.parse(await this.withScripts(written))
  }

  private async withScripts(written: { id: string; spec: unknown }): Promise<ProjectConnector> {
    return { ...written, scripts: await this.scriptsBeside(written.id, written.spec) }
  }

  private async scriptsBeside(id: string, spec: unknown) {
    const named = scriptsNamed(spec).map(({ script }) => script)
    if (named.length === 0) return {}
    return this.workspace.connectorScripts(id, named)
  }

  async list() {
    const [entries, sources] = await Promise.all([this.entries(), this.workspace.sources()])
    return Promise.all(entries.map((entry) => this.listed(entry, sources)))
  }

  private async listed(entry: ConnectorEntry, sources: SourceDef[]) {
    const { info, spec, facts, icon, raw, scripts: _scripts, scriptProblems, ...rest } = entry
    const addedFrom = await this.lineageOf(entry)
    const editedFromCommunity =
      entry.origin === 'project' && addedFrom !== null ? (isCopyEdited(raw, addedFrom) ?? false) : false
    return {
      ...rest,
      hasIcon: icon !== null,
      ...connectorCapabilities(info),
      addedFrom,
      editedFromCommunity,
      sources: sources.filter((s) => s.connector === entry.id).map((s) => s.id),
      streams: spec && facts ? streamSummaries(spec, facts, scriptProblems) : null,
    }
  }

  private async lineageOf(entry: { id: string; origin: ConnectorOrigin }) {
    if (entry.origin !== 'project') return null
    const raw = await this.workspace.addedFrom(entry.id).catch(() => null)
    const parsed = addedFromSchema.safeParse(raw)
    return parsed.success ? parsed.data : null
  }

  async addedFrom(id: string): Promise<AddedFrom | null> {
    return this.lineageOf(await this.entry(id))
  }

  async findByAddedFrom(
    communityId: string,
  ): Promise<{ id: string; from: AddedFrom; edited: boolean } | null> {
    const specs = await this.workspace.connectorSpecs()
    for (const written of specs) {
      const from = await this.lineageOf({ id: written.id, origin: 'project' })
      if (from?.connector === communityId) {
        return { id: written.id, from, edited: isCopyEdited(written.spec, from) ?? false }
      }
    }
    return null
  }

  async localIdForCommunity(communityId: string): Promise<string> {
    const specs = await this.workspace.connectorSpecs()
    const taken = new Set([...this.builtins.map((builtin) => builtin.id), ...specs.map((spec) => spec.id)])
    return allocateLocalId(communityId, taken)
  }

  async detail(entry: ConnectorEntry) {
    const sources = await this.workspace.sources()
    const listed = await this.listed(entry, sources)
    const raw = await this.rawSpec(entry)
    const tests = this.tester.history(entry.id)
    const streamDetails = entry.spec && entry.facts ? streamDetailsByName(entry.spec, entry.facts) : {}
    return {
      ...listed,
      spec: raw ?? null,
      scripts: entry.scripts,
      streamDetails,
      testSettings: await this.testSettings(entry),
      lastTest: tests?.latest ?? null,
      previousTest: tests?.previous ?? null,
    }
  }

  async communityEntry(connector: CommunitySpec): Promise<ConnectorEntry> {
    const parsedId = parseCommunityId(connector.id)
    if (!parsedId) {
      const errors = [`Community id "${connector.id}" must be @author/slug`]
      return { ...brokenEntry(connector.id, connector.spec, 'community', errors), raw: connector.spec }
    }
    const { parseConnectorSpec } = await loadDeclarativeSdk()
    const parsed = parseConnectorSpec(connector.spec)
    if ('problems' in parsed) {
      const errors = parsed.problems.map((problem) => problem.message)
      return { ...brokenEntry(connector.id, connector.spec, 'community', errors), raw: connector.spec }
    }
    const base = specEntry(parsed, 'community')
    const entry = {
      ...base,
      id: connector.id,
      info: base.info ? { ...base.info, id: connector.id } : null,
      raw: connector.spec,
    }
    if (parsed.spec.id === parsedId.slug) return entry
    const errors = [`id "${parsed.spec.id}" doesn't match the slug "${parsedId.slug}" in "${connector.id}"`]
    return { ...entry, info: null, errors }
  }

  private async rawSpec(entry: ConnectorEntry) {
    if (entry.origin === 'builtin') return null
    if (entry.raw !== undefined) return entry.raw
    return (await this.workspace.connectorSpec(entry.id))?.spec
  }

  async entry(id: string) {
    const entry = await this.findEntry(id)
    if (!entry) throw new Error(`Unknown connector "${id}"`)
    return entry
  }

  async findEntry(id: string) {
    const builtin = this.builtinById.get(id)
    if (builtin) return builtin
    const written = await this.workspace.connectorSpec(id)
    if (!written) {
      this.parsedProjects.forget(id)
      return null
    }
    return this.projectEntryFrom(written)
  }

  async streamValidation(id: string): Promise<StreamValidation> {
    const entry = await this.findEntry(id)
    return entry?.spec ? streamValidationOf(entry.spec) : { kind: 'none' }
  }

  async openSession(id: string, options: SessionOptions) {
    return this.sessions.open(await this.entry(id), options)
  }

  inSession<T>(
    connector: ConnectorInfo,
    options: SessionOptions,
    work: (session: ConnectorSession, ctx: CallContext) => Promise<T>,
  ) {
    return this.sessions.inSession(connector, options, work)
  }

  showSignIn(connector: ConnectorInfo, options: SessionOptions) {
    return this.sessions.showSignIn(connector, options)
  }

  async inspectionPage(id: string, url: URL, config: Record<string, unknown>) {
    return this.sessions.inspectionPage(id, await this.findEntry(id), url, config)
  }

  async get(id: string) {
    const entry = await this.entry(id)
    return runnable(entry)
  }

  async validate(
    input: unknown,
    scripts: StreamScripts = {},
  ): Promise<AcceptedSave | { problems: SpecProblem[] }> {
    const { parseConnectorSpec } = await loadDeclarativeSdk()
    const parsed = parseConnectorSpec(input, { ...(await this.savedScriptsFor(input)), ...scripts })
    if ('problems' in parsed) return parsed
    const { spec, facts } = parsed
    const builtin = this.builtins.some((c) => c.id === spec.id)
    if (builtin) {
      return {
        problems: [{ path: ['id'], message: `"${spec.id}" is a built-in connector; pick another id` }],
      }
    }
    return { spec, facts, input, scripts }
  }

  private async savedScriptsFor(input: unknown) {
    const id = typeof input === 'object' && input !== null ? (input as { id?: unknown }).id : undefined
    if (typeof id !== 'string' || !(await this.hasProject(id))) return {}
    return this.scriptsBeside(id, input)
  }

  private async writtenScripts(id: string) {
    const written = await this.workspace.connectorSpec(id)
    return written ? this.scriptsBeside(id, written.spec) : {}
  }

  private async hasProject(id: string) {
    return (await this.workspace.connectorSpec(id)) !== null
  }

  async write({ spec, facts, input, scripts }: AcceptedSave) {
    const before = await this.writtenScripts(spec.id)
    const undeclared = await this.secretsNoLongerDeclared(spec)
    await this.workspace.saveConnectorScripts(spec.id, scripts)
    await this.workspace.saveConnectorSpec(spec.id, input)
    const named = new Set(scriptsNamed(input).map(({ script }) => script))
    for (const file of Object.keys(before).filter((written) => !named.has(written))) {
      await this.workspace.removeConnectorScript(spec.id, file)
    }
    await this.binding.deleteSecrets(undeclared.scopes, undeclared.keys)
    const streams = streamSummaries(spec, facts).map(({ name, columns, syncMode }) => ({
      name,
      columns,
      syncMode,
    }))
    return { saved: true as const, id: spec.id, streams }
  }

  private async secretsNoLongerDeclared(spec: AcceptedSave['spec']) {
    const was = await this.findEntry(spec.id)
    const keys = was ? secretKeysDropped({ was, now: { configFields: configFieldsOf(spec) } }) : []
    return { keys, scopes: keys.length > 0 ? await this.secretScopes(spec.id) : [] }
  }

  private async secretScopes(id: string) {
    const sources = await this.workspace.sources()
    return [testSecretsScope(id), ...sources.filter((s) => s.connector === id).map((s) => s.id)]
  }

  async addedCopy(connector: CommunitySpec): Promise<ConnectorCopy> {
    const existing = await this.findByAddedFrom(connector.id)
    if (existing) {
      throw new Error(
        `Community connector "${connector.id}" is already in this project as "${existing.id}"; add a source using "${existing.id}" instead.`,
      )
    }
    const localId = await this.localIdForCommunity(connector.id)
    return buildCommunityCopy(connector, 'added', localId)
  }

  async updatedCopy(localId: string, connector: CommunitySpec): Promise<ConnectorCopy> {
    const own = await this.hasProject(localId)
    if (!own) throw new Error(`This project has no connector "${localId}" to update`)
    return buildCommunityCopy(connector, 'updated', localId)
  }

  infoOf(copy: ConnectorCopy) {
    return runnable(specEntry(copy, 'project'))
  }

  async writeCopy(copy: ConnectorCopy) {
    const saved = await this.write({ ...copy, scripts: {} })
    await this.workspace.saveAddedFrom(copy.spec.id, copy.from)
    return saved
  }

  async remove(id: string) {
    const entry = await this.entry(id)
    if (entry.origin === 'builtin') throw new Error('Built-in connectors cannot be deleted')
    await this.workspace.deleteConnector(id)
    await this.workspace.deleteConnectorTestConfig(id)
    await this.binding.delete(testSecretsScope(id), entry)
    this.tester.forget(id)
  }

  async testSettings(entry: ConnectorEntry) {
    const [config, credentials] = await Promise.all([
      this.workspace.connectorTestConfig(entry.id),
      this.binding.saved(testSecretsScope(entry.id), entry),
    ])
    return { config, credentials }
  }

  async secretsForMasking(id: string) {
    const entry = await this.findEntry(id)
    const scopes = await this.secretScopes(id)
    const saved = await Promise.all(
      scopes.map(async (scope) => {
        const secrets = await this.binding.forMasking(scope, entry)
        return Object.entries(secrets).map(([key, value]) => [`${scope}.${key}`, value] as const)
      }),
    )
    return Object.fromEntries(saved.flat())
  }

  async saveTestSettings(entry: ConnectorEntry, input: ConnectorTestSettings) {
    const id = entry.id
    if (input.config) {
      const saved = await this.workspace.connectorTestConfig(id)
      const config = { ...saved }
      for (const field of entry.configFields.filter((f) => f.type !== 'secret')) {
        if (field.key in input.config) config[field.key] = input.config[field.key]
      }
      await this.workspace.saveConnectorTestConfig(id, config)
    }
    const secrets = Object.fromEntries(
      Object.entries(input.secrets ?? {}).filter(([key]) =>
        entry.configFields.some((f) => f.key === key && f.type === 'secret'),
      ),
    )
    if (Object.keys(secrets).length > 0) await this.binding.saveTestSecrets(entry, secrets)
    return this.testSettings(entry)
  }

  test(entry: ConnectorEntry, run: ConnectorTestRun) {
    return this.tester.run(entry, run)
  }
}
