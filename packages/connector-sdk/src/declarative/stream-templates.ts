import type { ConnectorContext, LandedName, LandedNames, StreamSchema } from '../connector.ts'
import { formatClashNote, pinWarehouseNames, secretNamed } from '../landed-names.ts'
import { columnName } from '../normalize.ts'
import { singular } from '../plurals.ts'
import { isPartitionValue } from './page-records.ts'
import { listValues } from './partitions.ts'
import type { PageReader } from './read-run-pages.ts'
import type { PartitionResolver } from './read-run-partitions.ts'
import type { RunTables } from './run-tables.ts'
import {
  templateAsStream,
  templateDefaultSelected,
  type ConfigFieldSpec,
  type StreamSpec,
  type StreamTemplateSpec,
} from './spec.ts'

const MAX_TEMPLATE_STREAMS = 500

export interface ExpandedTemplateStream {
  stream: StreamSpec
  source: string
  defaultSelected: boolean
}

export interface ExpandedTemplates {
  instances: ExpandedTemplateStream[]
  unavailable: StreamSchema[]
}

interface Candidate {
  template: StreamTemplateSpec
  item: unknown
  rawName: string
  rawSourceId: string
  source: string
  wanted: string
}

function singularStreamName(raw: string): string {
  return singular(columnName(raw))
}

function normalizeStructuredEntry(field: ConfigFieldSpec | undefined, entry: unknown): unknown {
  if (
    !field ||
    field.type !== 'structured_list' ||
    !entry ||
    typeof entry !== 'object' ||
    Array.isArray(entry)
  ) {
    return entry
  }
  const record = entry as Record<string, unknown>
  const normalized: Record<string, unknown> = { ...record }
  for (const sub of field.fields ?? []) {
    if (sub.type === 'list' && sub.key in normalized) {
      normalized[sub.key] = listValues(normalized[sub.key])
    }
  }
  return normalized
}

function parseTemplateSource(source: string): { templateId: string; rawSourceId: string } | null {
  const colon = source.indexOf(':')
  if (colon <= 0) return null
  return { templateId: source.slice(0, colon), rawSourceId: source.slice(colon + 1) }
}

function refuseSecretStreamNames(names: readonly string[], secrets: Record<string, string>) {
  const leaked = secretNamed(names, secrets)
  if (leaked.length === 0) return
  throw new Error(
    `streamTemplates: a template named a stream with one of the source's secret values (${leaked.join(', ')}), ` +
      'so the run reads nothing rather than store or show it.',
  )
}

function unavailableLandedSchema(
  entry: LandedNames,
  rawSourceId: string,
  template: StreamTemplateSpec,
  discoveryStream: string,
): StreamSchema {
  return {
    name: entry.name,
    primaryKey: [],
    columns: {},
    syncMode: template.incremental ? 'incremental' : 'snapshot',
    ...(templateDefaultSelected(template) ? {} : { defaultSelected: false }),
    sourceNames: {
      stream: entry.source,
      columnSources: Object.fromEntries(entry.columns.map(({ name, source }) => [name, source])),
    },
    unavailable:
      `Stream "${entry.name}" (source "${rawSourceId}") was not returned by discovery stream ` +
      `"${discoveryStream}"; it may have been deleted upstream.`,
  }
}

function unavailableSelectedSchema(name: string): StreamSchema {
  return {
    name,
    primaryKey: [],
    columns: {},
    syncMode: 'snapshot',
    unavailable:
      `Stream "${name}" is selected for this source, but live discovery did not return it; ` +
      'it may have been deleted upstream.',
  }
}

function missingLandedEndpointStreams(
  landed: readonly LandedNames[],
  templateById: ReadonlyMap<string, StreamTemplateSpec>,
  activeSources: ReadonlySet<string>,
  activeNames: ReadonlySet<string>,
): StreamSchema[] {
  const unavailable: StreamSchema[] = []
  for (const entry of landed) {
    const parsed = parseTemplateSource(entry.source)
    if (!parsed) continue
    const template = templateById.get(parsed.templateId)
    if (template?.from.type !== 'stream') continue
    if (activeSources.has(entry.source) || activeNames.has(entry.name)) continue
    unavailable.push(unavailableLandedSchema(entry, parsed.rawSourceId, template, template.from.stream))
  }
  return unavailable
}

function isConfigTemplateEntry(
  entry: LandedNames | undefined,
  templateById: ReadonlyMap<string, StreamTemplateSpec>,
) {
  const parsed = entry ? parseTemplateSource(entry.source) : null
  return parsed !== null && templateById.get(parsed.templateId)?.from.type === 'config'
}

function missingSelectedEndpointStreams(
  selected: readonly string[],
  landed: readonly LandedNames[],
  templateById: ReadonlyMap<string, StreamTemplateSpec>,
  activeNames: ReadonlySet<string>,
  emitted: Set<string>,
): StreamSchema[] {
  const landedByName = new Map(landed.map((entry) => [entry.name, entry]))
  const unavailable: StreamSchema[] = []
  for (const name of selected) {
    if (activeNames.has(name) || emitted.has(name)) continue
    if (isConfigTemplateEntry(landedByName.get(name), templateById)) continue
    unavailable.push(unavailableSelectedSchema(name))
    emitted.add(name)
  }
  return unavailable
}

export class StreamTemplateExpander {
  private readonly streamCache = new Map<string, Promise<unknown[]>>()

  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly pages: PageReader,
    private readonly partitions: PartitionResolver,
  ) {}

  async expand(landed: readonly LandedNames[], selected?: readonly string[]): Promise<ExpandedTemplates> {
    const { streamTemplates } = this.tables.spec
    if (streamTemplates.length === 0) return { instances: [], unavailable: [] }
    const candidates = await this.collectCandidates(streamTemplates)
    refuseSecretStreamNames(
      candidates.flatMap((c) => [c.rawName, c.wanted, c.rawSourceId]),
      this.ctx.secrets,
    )
    const reserved: LandedName[] = this.tables.spec.streams.map((stream) => ({
      name: stream.name,
      source: stream.name,
    }))
    const pinned = pinWarehouseNames(
      candidates.map(({ source, wanted }) => ({ source, written: wanted })),
      landed.map(({ name, source }) => ({ name, source })),
      reserved,
    )
    refuseSecretStreamNames(pinned.names, this.ctx.secrets)
    for (const clash of pinned.clashes) {
      this.ctx.log(formatClashNote((sources) => `Streams ${sources}`, clash))
    }
    const instances = this.registerInstances(candidates, pinned.names)
    const unavailable = this.missingEndpointStreams(landed, selected, candidates, pinned.names)
    return { instances, unavailable }
  }

  private registerInstances(
    candidates: readonly Candidate[],
    names: readonly string[],
  ): ExpandedTemplateStream[] {
    const instances: ExpandedTemplateStream[] = []
    for (const [i, candidate] of candidates.entries()) {
      const name = names[i]
      if (!name) continue
      const stream = templateAsStream(candidate.template, name)
      this.tables.registerStream(stream, { item: candidate.item, source: candidate.source })
      instances.push({
        stream,
        source: candidate.source,
        defaultSelected: templateDefaultSelected(candidate.template),
      })
    }
    return instances
  }

  private missingEndpointStreams(
    landed: readonly LandedNames[],
    selected: readonly string[] | undefined,
    candidates: readonly Candidate[],
    names: readonly string[],
  ): StreamSchema[] {
    const templateById = new Map(this.tables.spec.streamTemplates.map((template) => [template.id, template]))
    const activeSources = new Set(candidates.map((c) => c.source))
    const activeNames = new Set([
      ...this.tables.spec.streams.filter((stream) => !stream.hidden).map((stream) => stream.name),
      ...names,
    ])
    const fromLanded = missingLandedEndpointStreams(landed, templateById, activeSources, activeNames)
    if (!this.tables.spec.streamTemplates.some((template) => template.from.type === 'stream')) {
      return fromLanded
    }
    const emitted = new Set(fromLanded.map((stream) => stream.name))
    return [
      ...fromLanded,
      ...missingSelectedEndpointStreams(selected ?? [], landed, templateById, activeNames, emitted),
    ]
  }

  private async collectCandidates(templates: readonly StreamTemplateSpec[]): Promise<Candidate[]> {
    const candidates: Candidate[] = []
    const seenSources = new Set<string>()
    for (const template of templates) {
      const items = await this.itemsFor(template)
      for (const item of items) {
        const candidate = await this.buildCandidate(template, item)
        if (seenSources.has(candidate.source)) continue
        seenSources.add(candidate.source)
        candidates.push(candidate)
        if (candidates.length > MAX_TEMPLATE_STREAMS) {
          throw new Error(
            `streamTemplates: expanded more than ${MAX_TEMPLATE_STREAMS} streams (capped at ${MAX_TEMPLATE_STREAMS}); ` +
              'narrow down the discovery stream or settings to reduce the number of streams.',
          )
        }
      }
    }
    return candidates
  }

  private async buildCandidate(template: StreamTemplateSpec, item: unknown): Promise<Candidate> {
    const where = `streamTemplates.${template.id}`
    const input = this.tables.templates.input(this.ctx, {}, { item })
    const rawNameValue = await this.tables.templates.compute(template.name, `${where}.name`, input)
    if (!isPartitionValue(rawNameValue) || String(rawNameValue).trim() === '') {
      throw new Error(`${where}.name: "${template.name}" gave no stream name`)
    }
    const rawSourceValue = await this.tables.templates.compute(template.sourceId, `${where}.sourceId`, input)
    if (!isPartitionValue(rawSourceValue) || String(rawSourceValue).trim() === '') {
      throw new Error(`${where}.sourceId: "${template.sourceId}" gave no source id`)
    }
    const rawName = String(rawNameValue).trim()
    const rawSourceId = String(rawSourceValue).trim()
    return {
      template,
      item,
      rawName,
      rawSourceId,
      source: `${template.id}:${rawSourceId}`,
      wanted: singularStreamName(rawName),
    }
  }

  private async itemsFor(template: StreamTemplateSpec): Promise<unknown[]> {
    if (template.from.type === 'config') {
      const { key } = template.from
      const raw = this.ctx.config[key]
      if (raw === undefined || raw === null) return []
      if (!Array.isArray(raw)) {
        throw new Error(`config.${key}: must be a list of entries for streamTemplates.${template.id}`)
      }
      const field = this.tables.spec.config.find((candidate) => candidate.key === key)
      return raw.map((entry) => normalizeStructuredEntry(field, entry))
    }
    return this.discoveryItems(template.id, template.from.stream)
  }

  private discoveryItems(templateId: string, streamName: string): Promise<unknown[]> {
    let pending = this.streamCache.get(streamName)
    if (!pending) {
      pending = this.readDiscoveryStream(templateId, streamName)
      this.streamCache.set(streamName, pending)
    }
    return pending
  }

  private async readDiscoveryStream(templateId: string, streamName: string): Promise<unknown[]> {
    const stream = this.tables.byName.get(streamName)
    if (!stream) {
      throw new Error(`streamTemplates.${templateId}: from.stream "${streamName}" isn't in this spec`)
    }
    const parts = (await this.partitions.partitionsOf(stream)).partitions
    const items: unknown[] = []
    for (const partition of parts) {
      const pages = this.pages.readPages(stream, partition, {
        collect: (records) => {
          for (const record of records) items.push(record)
        },
        lookups: 'all',
      })
      for await (const _ of pages) {
      }
    }
    return items
  }
}
