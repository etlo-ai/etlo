import {
  defineConnector,
  type ColumnType,
  type Connector,
  type ConnectorContext,
  type DiscoverRequest,
  type OptionsRequest,
  type ReadRequest,
  type StreamSchema,
} from '../connector.ts'
import { normalizeStreams, type StreamLayout } from '../normalize.ts'
import { partitionNames, partitionParts, syncOrder } from './partitions.ts'
import { ReadRun } from './read-run.ts'
import { SpecRequests, type TemplateRenderer } from './request-builder.ts'
import {
  computeFieldPaths,
  computeKnownFields,
  computeMappedFields,
  streamColumns,
  streamSchemaOf,
  type StaticSpecTables,
} from './run-tables.ts'
import {
  connectorSpecSchema,
  templateAsStream,
  type ConnectorSpec,
  type ConnectorSpecInput,
  type StreamSpec,
} from './spec.ts'
import {
  isScriptProblem,
  streamScriptProblems,
  unloadableScripts,
  type StreamScripts,
} from './stream-script.ts'

import { configKeys, neededKeys, problem, specProblems, type SpecProblem } from './spec-problems.ts'

export type { ConnectorSpec, ConnectorSpecInput, HttpConnectorSpecInput } from './spec.ts'
export type { SpecPath, SpecProblem } from './spec-problems.ts'
export { scriptsNamed, type NamedScript, type StreamScripts } from './stream-script.ts'

export interface SpecFacts {
  configKeys: Set<string>
  neededKeys: Set<string>
  streams: { stream: StreamSchema; layout: StreamLayout }[]
  templates: { stream: StreamSchema; layout: StreamLayout }[]
}

export interface ParsedSpec {
  spec: ConnectorSpec
  facts: SpecFacts
}

export function parseConnectorSpec(
  input: unknown,
  scripts: StreamScripts = {},
): ParsedSpec | { problems: SpecProblem[] } {
  const loaded = loadConnectorSpec(input, scripts)
  if ('problems' in loaded) return loaded
  const { scriptProblems, ...parsed } = loaded
  return scriptProblems.length > 0 ? { problems: scriptProblems } : parsed
}

export function loadConnectorSpec(
  input: unknown,
  scripts: StreamScripts = {},
): (ParsedSpec & { scriptProblems: SpecProblem[] }) | { problems: SpecProblem[] } {
  const parsed = connectorSpecSchema.safeParse(input)
  if (!parsed.success) {
    const problems = parsed.error.issues.map((issue) => {
      const path = issue.path.map((key) => (typeof key === 'number' ? key : String(key)))
      return problem(path, `${path.join('.') || 'spec'}: ${issue.message}`)
    })
    return { problems }
  }
  const spec = parsed.data
  const problems = [
    ...specProblems(spec),
    ...streamScriptProblems(spec, input as ConnectorSpecInput, scripts),
  ]
  if (!problems.every(isScriptProblem)) return { problems }
  const facts: SpecFacts = {
    configKeys: configKeys(spec),
    neededKeys: neededKeys(spec),
    streams: normalizeStreams(staticDiscoveredStreams(spec)),
    templates: normalizeStreams(staticTemplateStreams(spec)),
  }
  return { spec, facts, scriptProblems: problems }
}

function staticDiscoveredStreams(spec: ConnectorSpec): StreamSchema[] {
  const synced = syncOrder(spec).filter((stream) => !stream.hidden)
  return synced.map((stream) => streamSchemaOf(spec, stream, { staticOnly: true }))
}

function staticTemplateStreams(spec: ConnectorSpec): StreamSchema[] {
  return spec.streamTemplates.map((template) =>
    streamSchemaOf(spec, templateAsStream(template, template.id), { staticOnly: true }),
  )
}

import { configFieldsOf } from './spec-helpers.ts'

export { configFieldsOf }

function fieldOptionsFor(spec: ConnectorSpec, key: string) {
  const dot = key.indexOf('.')
  if (dot === -1) return spec.config.find((f) => f.key === key)?.options
  const parentKey = key.slice(0, dot)
  const subKey = key.slice(dot + 1)
  if (subKey.includes('.')) return undefined
  const parent = spec.config.find((f) => f.type === 'structured_list' && f.key === parentKey)
  return parent?.fields?.find((sub) => sub.key === subKey)?.options
}

class DeclarativeConnector implements StaticSpecTables {
  readonly byName: Map<string, StreamSpec>
  readonly namesByStream: Map<string, string[]>
  readonly parentPaths = new Map<string, string[]>()
  readonly requests: SpecRequests
  readonly templates: TemplateRenderer
  readonly columnsByStream: Map<string, Record<string, ColumnType>>
  readonly fieldPaths: Map<string, Record<string, string[]>>
  readonly mappedFields: Map<string, string[]>
  readonly knownFields: Map<string, Set<string>>
  readonly unloadableScripts: ReadonlyMap<string, string>
  private readonly runs = new WeakMap<ConnectorContext, ReadRun>()

  constructor(
    readonly spec: ConnectorSpec,
    readonly scripts: StreamScripts,
  ) {
    this.byName = new Map(spec.streams.map((s) => [s.name, s]))
    this.unloadableScripts = unloadableScripts(spec, scripts)
    this.namesByStream = new Map(spec.streams.map((s) => [s.name, partitionNames(spec, s)]))
    for (const stream of [...spec.streams, ...spec.streamTemplates]) {
      const parts = stream.partition ? partitionParts(stream.partition) : []
      for (const part of parts) {
        if (part.type === 'parent') this.readsPaths(part.stream, Object.values(part.values))
        if (part.type !== 'union') continue
        for (const source of part.from) {
          if (source.type === 'parent') this.readsPaths(source.stream, [source.path])
        }
      }
    }
    this.requests = new SpecRequests(spec)
    this.templates = this.requests.templates
    this.columnsByStream = new Map(spec.streams.map((s) => [s.name, streamColumns(spec, s)]))
    this.fieldPaths = new Map(
      spec.streams.map((s) => [s.name, computeFieldPaths(s, this.namesByStream.get(s.name) ?? [])]),
    )
    this.mappedFields = new Map(
      spec.streams.map((s) => [s.name, computeMappedFields(s, this.fieldPaths.get(s.name) ?? {})]),
    )
    this.knownFields = new Map(
      spec.streams.map((s) => [
        s.name,
        computeKnownFields(
          s,
          this.mappedFields.get(s.name) ?? [],
          this.namesByStream.get(s.name) ?? [],
          this.parentPaths.get(s.name) ?? [],
        ),
      ]),
    )
  }

  runFor(ctx: ConnectorContext) {
    let run = this.runs.get(ctx)
    if (!run) this.runs.set(ctx, (run = new ReadRun(this, ctx)))
    return run
  }

  async check(ctx: ConnectorContext) {
    const run = this.runFor(ctx)
    if (this.spec.account) {
      await run.readAccount(this.spec.account)
      return
    }
    await run.check()
  }

  async discover(ctx: ConnectorContext, { landed, selected }: DiscoverRequest) {
    return this.runFor(ctx).discover(landed, selected)
  }

  async options(ctx: ConnectorContext, { field: key, limit }: OptionsRequest) {
    const options = fieldOptionsFor(this.spec, key)
    if (!options) throw new Error(`config.${key} has no options to load`)
    const loaded = await this.runFor(ctx).readOptions(options, limit)
    return { options: loaded.options, complete: loaded.complete && !loaded.skipped }
  }

  async account(ctx: ConnectorContext) {
    if (!this.spec.account) throw new Error(`${this.spec.name} declares no account`)
    return this.runFor(ctx).readAccount(this.spec.account)
  }

  read(
    ctx: ConnectorContext,
    { stream, state, overwrite, expected, failedParents, evolvedColumns, evolvedColumnSources }: ReadRequest,
  ) {
    const streamSpec = this.byName.get(stream.name)
    if (streamSpec?.hidden) {
      throw new Error(
        `streams.${stream.name} is hidden: it's only read as another stream's parent, not synced`,
      )
    }
    if (!streamSpec && this.spec.streamTemplates.length === 0) {
      throw new Error(
        `Unknown stream ${stream.name}: the spec declares no stream of that name; read one that discover() lists`,
      )
    }
    const run = this.runFor(ctx)
    run.parentsFailed(failedParents ?? [])
    if (streamSpec) {
      return run.readStream(streamSpec, state, {
        expected,
        requested: stream,
        evolvedColumns,
        evolvedColumnSources,
        overwrite,
      })
    }
    return run.readRequested(stream, state, { expected, evolvedColumns, evolvedColumnSources, overwrite })
  }

  private readsPaths(parent: string, paths: string[]) {
    const known = this.parentPaths.get(parent) ?? []
    this.parentPaths.set(parent, [...new Set([...known, ...paths])])
  }
}

export function connectorFromSpec(spec: ConnectorSpec, scripts: StreamScripts = {}): Connector {
  const connector = new DeclarativeConnector(spec, scripts)
  return defineConnector({
    id: spec.id,
    name: spec.name,
    version: spec.version,
    description: spec.description,
    hosts: spec.hosts,
    configFields: configFieldsOf(spec),
    check: (ctx) => connector.check(ctx),
    discover: (ctx, request) => connector.discover(ctx, request),
    options: (ctx, request) => connector.options(ctx, request),
    account: (ctx) => connector.account(ctx),
    read: (ctx, request) => connector.read(ctx, request),
  })
}
