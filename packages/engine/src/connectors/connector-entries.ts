import {
  configFieldsOf,
  syncedStreams,
  templateDefaultSelected,
  type ConfigField,
  type ConnectionStringFormat,
  type Connector,
  type ConnectorCategory,
  type ConnectorSpec,
  type SourceRead,
  type SpecFacts,
  type SpecProblem,
  type StreamScripts,
} from '@etlo/connector-sdk'
import type { LaunchTarget } from '../connector-side/session-start.ts'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import type { ConnectorOrigin } from '../shared/types.ts'

export type StreamValidation =
  | { kind: 'none' }
  | { kind: 'static'; streams: string[] }
  | {
      kind: 'dynamic'
      staticStreams: string[]
      hasOptInTemplate: boolean
      hasOptOutTemplate: boolean
    }

export function streamValidationOf(spec: ConnectorSpec): StreamValidation {
  const staticStreams = syncedStreams(spec).map((stream) => stream.name)
  if (spec.streamTemplates.length === 0) return { kind: 'static', streams: staticStreams }
  return {
    kind: 'dynamic',
    staticStreams,
    hasOptInTemplate: spec.streamTemplates.some((template) => !templateDefaultSelected(template)),
    hasOptOutTemplate: spec.streamTemplates.some((template) => templateDefaultSelected(template)),
  }
}

export function connectorCapabilities(info: ConnectorInfo | null) {
  return {
    hasAccount: info?.hasAccount ?? false,
    hasTest: info?.hasTest ?? false,
    hasStreamTemplates: info?.hasStreamTemplates ?? false,
    sourceRead: info?.sourceRead
      ? { ...info.sourceRead.chosenBy, databaseBy: info.sourceRead.databaseBy }
      : null,
  }
}

export interface ConnectorInfo extends Pick<
  Connector,
  'id' | 'name' | 'version' | 'description' | 'hosts' | 'configFields'
> {
  hasCheck: boolean
  hasTest: boolean
  hasAccount: boolean
  hasStreamTemplates: boolean
  sourceRead: Pick<SourceRead, 'chosenBy' | 'databaseBy'> | null
  target: LaunchTarget
}

export type ScriptProblems = ReadonlyMap<string, string[]>

export interface ConnectorEntry {
  id: string
  name: string
  description: string | null
  version: string | null
  origin: ConnectorOrigin
  hosts: string[]
  configFields: ConfigField[]
  connectionString: ConnectionStringFormat | null
  icon: string | null
  category: ConnectorCategory | null
  setup: ConnectorSpec['setup'] | null
  info: ConnectorInfo | null
  spec: ConnectorSpec | null
  facts: SpecFacts | null
  scripts: StreamScripts
  scriptProblems: ScriptProblems
  raw: unknown
  errors: string[]
}

const ENTRY_DEFAULTS = {
  hosts: [],
  configFields: [],
  connectionString: null,
  icon: null,
  category: null,
  setup: null,
  info: null,
  spec: null,
  facts: null,
  scripts: {},
  scriptProblems: new Map(),
  raw: null,
  errors: [],
} satisfies Partial<ConnectorEntry>

type ConnectorCalls = Pick<
  ConnectorInfo,
  'hasCheck' | 'hasTest' | 'hasAccount' | 'hasStreamTemplates' | 'sourceRead' | 'target'
>

function infoOf(connector: Omit<ConnectorInfo, keyof ConnectorCalls>, calls: ConnectorCalls): ConnectorInfo {
  const { id, name, version, description, hosts, configFields } = connector
  return { id, name, version, description, hosts, configFields, ...calls }
}

export const builtinEntry = (connector: Connector): ConnectorEntry => ({
  ...ENTRY_DEFAULTS,
  id: connector.id,
  name: connector.name,
  description: connector.description,
  version: connector.version,
  origin: 'builtin',
  hosts: connector.hosts,
  configFields: connector.configFields,
  connectionString: connector.connectionString ?? null,
  icon: connector.icon ?? null,
  info: infoOf(connector, {
    hasCheck: connector.check !== undefined,
    hasTest: connector.test !== undefined,
    hasAccount: connector.account !== undefined,
    hasStreamTemplates: false,
    sourceRead: connector.sourceRead
      ? { chosenBy: connector.sourceRead.chosenBy, databaseBy: connector.sourceRead.databaseBy }
      : null,
    target: { kind: 'builtin', id: connector.id },
  }),
})

export const specEntry = (
  { spec, facts }: { spec: ConnectorSpec; facts: SpecFacts },
  origin: Exclude<ConnectorOrigin, 'builtin'>,
  scripts: StreamScripts = {},
): ConnectorEntry => ({
  ...ENTRY_DEFAULTS,
  id: spec.id,
  name: spec.name,
  description: spec.description,
  version: spec.version,
  origin,
  hosts: spec.hosts,
  configFields: configFieldsOf(spec),
  icon: spec.icon ?? null,
  category: spec.category ?? null,
  setup: spec.setup ?? null,
  info: infoOf(
    { ...spec, configFields: configFieldsOf(spec) },
    {
      hasCheck: true,
      hasTest: false,
      hasAccount: spec.account !== undefined,
      hasStreamTemplates: spec.streamTemplates.length > 0,
      sourceRead: null,
      target: { kind: 'declarative', spec, scripts },
    },
  ),
  spec,
  facts,
  scripts,
})

function brokenField(raw: unknown, key: 'name' | 'description' | 'version') {
  if (typeof raw !== 'object' || raw === null) return null
  const value: unknown = (raw as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : null
}

export function brokenEntry(
  id: string,
  raw: unknown,
  origin: Exclude<ConnectorOrigin, 'builtin'>,
  errors: string[],
): ConnectorEntry {
  const name = brokenField(raw, 'name') ?? id
  const description = brokenField(raw, 'description')
  const version = brokenField(raw, 'version')
  return { ...ENTRY_DEFAULTS, id, name, description, version, origin, raw, errors }
}

export interface ProjectConnector {
  id: string
  spec: unknown
  scripts: StreamScripts
}

function scriptProblemsByStream(spec: ConnectorSpec, problems: SpecProblem[]): ScriptProblems {
  const byStream = new Map<string, string[]>()
  for (const { path, message } of problems) {
    const name = spec.streams[Number(path[1])]?.name
    if (name !== undefined) byStream.set(name, [...(byStream.get(name) ?? []), message])
  }
  return byStream
}

async function projectEntry({ id, spec: raw, scripts }: ProjectConnector): Promise<ConnectorEntry> {
  const { loadConnectorSpec } = await loadDeclarativeSdk()
  const loaded = loadConnectorSpec(raw, scripts)
  if ('problems' in loaded) {
    const errors = loaded.problems.map((problem) => problem.message)
    return brokenEntry(id, raw, 'project', errors)
  }
  const scriptProblems = scriptProblemsByStream(loaded.spec, loaded.scriptProblems)
  const entry = { ...specEntry(loaded, 'project', scripts), raw, scriptProblems }
  if (loaded.spec.id === id) return entry
  const errors = [`id "${loaded.spec.id}" doesn't match its folder connectors/${id}`]
  return { ...entry, id, info: null, errors }
}

export class ProjectConnectorCache {
  private readonly entries = new Map<string, { fingerprint: string; entry: ConnectorEntry }>()

  async parse(connector: ProjectConnector): Promise<ConnectorEntry> {
    const fingerprint = JSON.stringify([connector.spec, connector.scripts])
    const cached = this.entries.get(connector.id)
    if (cached && cached.fingerprint === fingerprint) return cached.entry
    const entry = await projectEntry(connector)
    this.entries.set(connector.id, { fingerprint, entry })
    return entry
  }

  forget(id: string) {
    this.entries.delete(id)
  }

  retainOnly(activeIds: ReadonlySet<string>) {
    for (const id of this.entries.keys()) {
      if (!activeIds.has(id)) this.entries.delete(id)
    }
  }
}
