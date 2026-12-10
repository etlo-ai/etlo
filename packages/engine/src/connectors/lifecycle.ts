import {
  type AcceptedPublication,
  parentNames,
  redact,
  type SpecProblem,
  type StreamScripts,
  versionIsNewer,
} from '@etlo/connector-sdk'
import { z } from 'zod'
import { loadDeclarativeSdk } from '../shared/lazy-sdk.ts'
import { type ChangeContext, unchanged } from '../workspace/project-change.ts'
import type { Workspace } from '../workspace/workspace.ts'
import { isCopyEdited, specContentHash, specsMatch, specsMatchIgnoringId } from './community-update.ts'
import {
  streamValidationOf,
  type AddedFrom,
  type CommunitySpec,
  type ConnectorCopy,
  type ConnectorInfo,
  type ConnectorRegistry,
  type StreamValidation,
} from './registry.ts'

export interface CommunityReads {
  latest(id: string): Promise<CommunitySpec>
  specAt(id: string, version: string): Promise<unknown>
}

export interface ConnectorToAdd {
  connector: ConnectorInfo
  streamValidation: StreamValidation
  folder: string
  testFrom: string
  write: () => Promise<void>
}

export interface WrittenStream extends Record<string, unknown> {
  name: string
}

export interface StreamSave {
  stream: WrittenStream
  scriptText: string | null
}

export type ScriptTextsByStream = Readonly<Record<string, string>>

const writtenSpecShape = z.looseObject({ streams: z.array(z.looseObject({ name: z.string() })) })

type WrittenSpec = Record<string, unknown> & { streams: WrittenStream[] }

interface WrittenConnector {
  id: string
  spec: WrittenSpec
}

interface SpecSave {
  message: (name: string) => string
  scripts: StreamScripts
  written?: WrittenConnector
  errors?: (problems: SpecProblem[]) => Promise<string[]>
}

const scriptFileOf = (stream: string) => `${stream}.js`

function withScript({ stream, scriptText }: StreamSave): { stream: WrittenStream; scripts: StreamScripts } {
  const { script: _named, ...declared } = stream
  if (scriptText === null) return { stream: declared as WrittenStream, scripts: {} }
  const file = scriptFileOf(stream.name)
  return { stream: { ...declared, script: file } as WrittenStream, scripts: { [file]: scriptText } }
}

type ScriptedSpec = { spec: unknown; scripts: StreamScripts } | { errors: string[] }

function withScripts(spec: unknown, texts: ScriptTextsByStream): ScriptedSpec {
  const named = Object.keys(texts)
  if (named.length === 0) return { spec, scripts: {} }
  const parsed = writtenSpecShape.safeParse(spec)
  const streams = parsed.success ? (spec as WrittenSpec).streams : []
  const unknown = named.filter((name) => !streams.some((stream) => stream.name === name))
  if (unknown.length > 0) {
    const known = streams.map((stream) => stream.name).join(', ') || 'none'
    return {
      errors: unknown.map(
        (name) => `scripts.${name}: the spec has no stream ${name} to run it; its streams: ${known}`,
      ),
    }
  }
  const saved = streams.map((stream) => {
    const scriptText = Object.hasOwn(texts, stream.name) ? texts[stream.name] : undefined
    return scriptText !== undefined ? withScript({ stream, scriptText }) : { stream, scripts: {} }
  })
  return {
    spec: { ...(spec as WrittenSpec), streams: saved.map((each) => each.stream) },
    scripts: Object.assign({}, ...saved.map((each) => each.scripts)) as StreamScripts,
  }
}

function idOf(spec: unknown) {
  if (typeof spec !== 'object' || spec === null) return undefined
  const id = (spec as { id?: unknown }).id
  return typeof id === 'string' ? id : undefined
}

function namedByStream({ path, message }: SpecProblem, streams: WrittenStream[]) {
  const [top, index, ...rest] = path
  if (top !== 'streams' || typeof index !== 'number') return message
  const name = streams[index]?.name
  if (name === undefined) return message
  const byIndex = `streams.${index}`
  if (message.startsWith(`${byIndex}.`) || message.startsWith(`${byIndex}:`)) {
    return `streams.${name}${message.slice(byIndex.length)}`
  }
  if (message.includes(`streams.${name}`)) return message
  return `${['streams', name, ...rest].join('.')}: ${message}`
}

function withKeptStreams(spec: Record<string, unknown>, written: WrittenConnector): Record<string, unknown> {
  const templates =
    !('streamTemplates' in spec) && 'streamTemplates' in written.spec
      ? { streamTemplates: written.spec.streamTemplates }
      : {}
  return { ...spec, streams: written.spec.streams, ...templates }
}

export interface ConnectorLifecycleOptions {
  workspace: Workspace
  connectors: ConnectorRegistry
}

export class ConnectorLifecycle {
  private readonly workspace: Workspace
  private readonly connectors: ConnectorRegistry

  constructor(options: ConnectorLifecycleOptions) {
    this.workspace = options.workspace
    this.connectors = options.connectors
  }

  async save(spec: unknown, texts: ScriptTextsByStream, context: ChangeContext) {
    const message = (name: string) => `Saved connector ${name}`
    const errors = async (problems: SpecProblem[]) => {
      const id = idOf(spec)
      const secrets = id === undefined ? {} : await this.connectors.secretsForMasking(id)
      return problems.map((problem) => redact(problem.message, secrets))
    }
    const written = await this.streamsToKeep(spec)
    const whole = written ? withKeptStreams(spec as Record<string, unknown>, written) : spec
    const scripted = withScripts(whole, texts)
    if ('errors' in scripted) return unchanged({ saved: false as const, errors: scripted.errors })
    const { scripts } = scripted
    return this.saveSpec(scripted.spec, { message, scripts, written, errors }, context)
  }

  async saveStream(id: string, save: StreamSave, context: ChangeContext) {
    const written = await this.writtenConnector(id)
    const { streams } = written.spec
    const { stream, scripts } = withScript(save)
    const at = streams.findIndex((candidate) => candidate.name === stream.name)
    const spliced = at === -1 ? [...streams, stream] : streams.with(at, stream)
    const plan = {
      message: (name: string) => `Saved stream ${stream.name} of ${name}`,
      scripts,
      written,
      errors: (problems: SpecProblem[]) => this.streamErrors(id, spliced, problems),
    }
    return this.saveSpec({ ...written.spec, streams: spliced }, plan, context)
  }

  async removeStream(id: string, name: string, context: ChangeContext) {
    const written = await this.writtenConnector(id)
    const { streams } = written.spec
    if (!streams.some((stream) => stream.name === name)) {
      const names = streams.map((stream) => stream.name).join(', ')
      throw new Error(`Unknown stream "${name}" in ${id}. Streams: ${names}`)
    }
    if (streams.length === 1) {
      throw new Error(
        `${name} is the last stream of ${id}, and a connector needs one. Delete the connector instead.`,
      )
    }
    await this.refuseDependedOn(id, name, written.spec)
    const kept = streams.filter((stream) => stream.name !== name)
    const plan = {
      message: (connector: string) => `Removed stream ${name} from ${connector}`,
      scripts: {},
      written,
      errors: (problems: SpecProblem[]) => this.streamErrors(id, kept, problems),
    }
    return this.saveSpec({ ...written.spec, streams: kept }, plan, context)
  }

  private async saveSpec(input: unknown, plan: SpecSave, { by, changes }: ChangeContext) {
    const checked = await this.connectors.validate(input, plan.scripts)
    if ('problems' in checked) {
      const errors = plan.errors
        ? await plan.errors(checked.problems)
        : checked.problems.map((problem) => problem.message)
      return unchanged({ saved: false as const, errors })
    }
    const { written } = plan
    if (written && checked.spec.id !== written.id) {
      const errors = [`id: "${checked.spec.id}" isn't ${written.id}, the connector being changed`]
      return unchanged({ saved: false as const, errors })
    }
    return changes.make({
      paths: [this.workspace.connectorFolder(checked.spec.id)],
      message: plan.message(checked.spec.name),
      by,
      check: written ? () => this.refuseChangedSince(written) : undefined,
      run: () => this.connectors.write(checked),
    })
  }

  private async streamsToKeep(spec: unknown) {
    if (typeof spec !== 'object' || spec === null || 'streams' in spec) return undefined
    const id = idOf(spec)
    if (id === undefined) return undefined
    const specs = await this.workspace.connectorSpecs()
    if (!specs.some((candidate) => candidate.id === id)) return undefined
    return this.writtenConnector(id)
  }

  private async writtenConnector(id: string): Promise<WrittenConnector> {
    const specs = await this.workspace.connectorSpecs()
    const spec = specs.find((candidate) => candidate.id === id)?.spec
    if (spec === undefined) {
      throw new Error(
        `This project holds no connector "${id}" of its own to change a stream of. A built-in's streams are code; ` +
          'a community connector is changed once it is added with a source.',
      )
    }
    if (!writtenSpecShape.safeParse(spec).success) {
      throw new Error(`${id}'s spec has no list of named streams; save it whole with save_connector`)
    }
    return { id, spec: spec as WrittenSpec }
  }

  private async refuseChangedSince(written: WrittenConnector) {
    const specs = await this.workspace.connectorSpecs()
    const now = specs.find((candidate) => candidate.id === written.id)?.spec
    if (specsMatch(now, written.spec)) return
    throw new Error(`${written.id} changed while this was saved; read it again and retry`)
  }

  private async refuseDependedOn(id: string, name: string, spec: WrittenSpec) {
    const { loadConnectorSpec } = await loadDeclarativeSdk()
    const parsed = loadConnectorSpec(spec)
    const children =
      'spec' in parsed ? parsed.spec.streams.filter((stream) => parentNames(stream).includes(name)) : []
    if (children.length > 0) {
      const names = children.map((stream) => stream.name).join(', ')
      throw new Error(`Streams of ${id} read ${name} as their parent; remove or change them first: ${names}`)
    }
    const sources = await this.workspace.sources()
    const syncing = sources.filter(
      (source) => source.connector === id && source.streams?.[name]?.enabled !== false,
    )
    if (syncing.length > 0) {
      const names = syncing.map((source) => source.name).join(', ')
      throw new Error(
        `Sources sync ${name}; turn it off in them first (set_source_streams), once the user agrees: ${names}`,
      )
    }
  }

  private async streamErrors(id: string, streams: WrittenStream[], problems: SpecProblem[]) {
    const secrets = await this.connectors.secretsForMasking(id)
    return problems.map((problem) => redact(namedByStream(problem, streams), secrets))
  }

  async copyFromCommunity(connector: CommunitySpec): Promise<ConnectorToAdd> {
    const copy = await this.connectors.addedCopy(connector)
    return {
      connector: this.connectors.infoOf(copy),
      streamValidation: streamValidationOf(copy.spec),
      folder: this.workspace.connectorFolder(copy.spec.id),
      testFrom: connector.id,
      write: async () => {
        await this.connectors.writeCopy(copy)
      },
    }
  }

  async recordPublished(
    localId: string,
    communityId: string,
    accepted: AcceptedPublication,
    { by, changes }: ChangeContext,
  ) {
    const input =
      localId === accepted.spec.id
        ? accepted.raw
        : { ...(accepted.raw as Record<string, unknown>), id: localId }
    const localParsed =
      localId === accepted.spec.id ? null : (await loadDeclarativeSdk()).parseConnectorSpec(input)
    if (localParsed && 'problems' in localParsed) {
      throw new Error(localParsed.problems.map((problem) => problem.message).join('; '))
    }
    const spec = localParsed ? localParsed.spec : accepted.spec
    const facts = localParsed ? localParsed.facts : accepted.facts
    const copy: ConnectorCopy = {
      spec,
      facts,
      input,
      from: {
        connector: communityId,
        version: accepted.spec.version,
        baseHash: specContentHash(accepted.raw),
      },
    }
    return changes.make({
      paths: [this.workspace.connectorFolder(localId)],
      message: `Published connector ${copy.spec.name} ${copy.spec.version}`,
      by,
      run: async () => {
        await this.connectors.writeCopy(copy)
        return { published: true as const, id: communityId, version: copy.spec.version }
      },
    })
  }

  async update(id: string, community: CommunityReads, { by, changes }: ChangeContext) {
    const from = await this.connectors.addedFrom(id)
    if (!from) {
      throw new Error(
        `Connector "${id}" wasn't added from the community, so there is no newer version to take`,
      )
    }
    const held = await community.latest(from.connector)
    if (!versionIsNewer(held.version, from.version)) {
      throw new Error(
        `Connector "${id}" was added from the community at ${from.version}, and the community holds ${held.version}, nothing newer`,
      )
    }
    const copy = await this.connectors.updatedCopy(id, held)
    await this.refuseEdited(id, copy.spec.name, from, held.version, community)
    return changes.make({
      paths: [this.workspace.connectorFolder(id)],
      message: `Updated connector ${copy.spec.name} to ${held.version} from the community`,
      by,
      run: async () => {
        await this.connectors.writeCopy(copy)
        return { id, version: held.version }
      },
    })
  }

  private async refuseEdited(
    id: string,
    name: string,
    from: AddedFrom,
    newer: string,
    community: CommunityReads,
  ) {
    const specs = await this.workspace.connectorSpecs()
    const copy = specs.find((spec) => spec.id === id)?.spec
    const editedLocally = isCopyEdited(copy, from)
    if (editedLocally === false) return
    if (editedLocally === true) {
      throw new Error(
        `Your copy of ${name} was edited since it was added from the community at ${from.version}. Publish the edit, or discard it, before updating to ${newer}.`,
      )
    }
    const added = await community.specAt(from.connector, from.version)
    if (added === undefined) {
      throw new Error(
        `Whether your copy of ${name} was edited can't be told: ${from.version}, which it was added from, is neither on this machine nor readable from the community now. Try again online; if the community no longer holds it, publish the copy, or remove it and add ${from.connector} from the community again.`,
      )
    }
    if (specsMatchIgnoringId(copy, added)) return
    throw new Error(
      `Your copy of ${name} was edited since it was added from the community at ${from.version}. Publish the edit, or discard it, before updating to ${newer}.`,
    )
  }

  async delete(id: string, { by, changes }: ChangeContext) {
    const sources = await this.workspace.sources()
    const used = sources.filter((source) => source.connector === id)
    if (used.length > 0) {
      throw new Error(`Remove the sources using it first: ${used.map((source) => source.name).join(', ')}`)
    }
    return changes.make({
      paths: [this.workspace.connectorFolder(id)],
      message: `Removed connector ${id}`,
      by,
      run: () => this.connectors.remove(id),
    })
  }
}
