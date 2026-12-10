import type { ColumnType, ShapeChange, SourceNames, StreamJsonSchema, StreamSchema } from '../connector.ts'
import { columnTypes } from '../json-schema.ts'
import { fieldPathList, pageFieldsRead, recordFieldsRead, topField } from './page-records.ts'
import { partitionNames } from './partitions.ts'
import type { RequestScope, SpecRequests, TemplateRenderer } from './request-builder.ts'
import { EXTRA_COLUMN } from './schema-drift.ts'
import { schemaDriftOf, type ConnectorSpec, type StreamSpec } from './spec.ts'
import type { StreamScripts } from './stream-script.ts'

export interface DiscoveredField {
  source: string
  column: string
  type: ColumnType
}

export interface DiscoveredContext {
  fields: DiscoveredField[]
}

export interface StreamSchemaOptions {
  onShapeChange?: ShapeChange
  sourceNames?: SourceNames
  staticOnly?: boolean
  defaultSelected?: boolean
}

export function streamColumns(spec: ConnectorSpec, stream: StreamSpec): Record<string, ColumnType> {
  const declared = columnTypes(stream.schema)
  const declaredType = (name: string) =>
    Object.hasOwn(declared, name) ? (declared[name] ?? 'VARCHAR') : 'VARCHAR'
  const partitionColumns = Object.fromEntries(
    partitionNames(spec, stream).map((name) => [name, declaredType(name)]),
  )
  return { ...partitionColumns, ...declared }
}

function streamPrimaryKey(spec: ConnectorSpec, stream: StreamSpec) {
  if (stream.primaryKey.length === 0) return []
  const partitioned = partitionNames(spec, stream).filter((name) => !stream.primaryKey.includes(name))
  return [...partitioned, ...stream.primaryKey]
}

function streamJsonSchema(spec: ConnectorSpec, stream: StreamSpec): StreamJsonSchema {
  const added = partitionNames(spec, stream).filter((name) => !(name in stream.schema.properties))
  if (added.length === 0) return stream.schema
  const properties = Object.fromEntries(
    added.map((name) => [name, { type: 'string' as const, description: 'Partition value' }]),
  )
  return { ...stream.schema, properties: { ...properties, ...stream.schema.properties } }
}

function extraColumnOf(stream: StreamSpec) {
  if (schemaDriftOf(stream) !== 'keep') return { columns: {}, properties: {} }
  const columns: Record<string, ColumnType> = { [EXTRA_COLUMN]: 'JSON' }
  const description = "Fields the schema doesn't list and values that didn't fit their column, by name"
  const properties = { [EXTRA_COLUMN]: { type: ['object', 'null'] as ('object' | 'null')[], description } }
  return { columns, properties }
}

export function streamSchemaOf(
  spec: ConnectorSpec,
  stream: StreamSpec,
  options: StreamSchemaOptions = {},
): StreamSchema {
  const extra = extraColumnOf(stream)
  const jsonSchema = streamJsonSchema(spec, stream)
  const columns = { ...streamColumns(spec, stream), ...extra.columns }
  const rawKey = streamPrimaryKey(spec, stream)
  const primaryKey = options.staticOnly ? rawKey.filter((key) => Object.hasOwn(columns, key)) : rawKey
  return {
    name: stream.name,
    primaryKey,
    columns,
    jsonSchema: { ...jsonSchema, properties: { ...jsonSchema.properties, ...extra.properties } },
    syncMode: stream.incremental ? 'incremental' : 'snapshot',
    ...(stream.incremental ? { cursorField: stream.incremental.cursorField } : {}),
    ...(schemaDriftOf(stream) === 'evolve' ? { evolvesColumns: true } : {}),
    ...(options.onShapeChange ? { onShapeChange: options.onShapeChange } : {}),
    ...(options.sourceNames ? { sourceNames: options.sourceNames } : {}),
    ...(options.defaultSelected === false ? { defaultSelected: false } : {}),
  }
}

export interface StaticSpecTables {
  spec: ConnectorSpec
  scripts: StreamScripts
  unloadableScripts: ReadonlyMap<string, string>
  byName: Map<string, StreamSpec>
  namesByStream: Map<string, string[]>
  parentPaths: Map<string, string[]>
  requests: SpecRequests
  templates: TemplateRenderer
  columnsByStream: Map<string, Record<string, ColumnType>>
  fieldPaths: Map<string, Record<string, string[]>>
  mappedFields: Map<string, string[]>
  knownFields: Map<string, Set<string>>
}

export function computeFieldPaths(stream: StreamSpec, partitioned: readonly string[]) {
  const columns = new Set([...Object.keys(stream.schema.properties), ...Object.keys(stream.fields)])
  return Object.fromEntries(
    [...columns]
      .filter((column) => !partitioned.includes(column) && !Object.hasOwn(stream.computed, column))
      .map((column) => [column, fieldPathList(stream.fields, column)]),
  )
}

export function computeMappedFields(stream: StreamSpec, fieldPaths: Record<string, string[]>) {
  const paths = Object.values(fieldPaths).flat()
  return [...paths.map(topField), ...recordFieldsRead(stream)]
}

export function computeKnownFields(
  stream: StreamSpec,
  mappedFields: readonly string[],
  partitioned: readonly string[],
  parentPaths: readonly string[],
) {
  return new Set([
    ...mappedFields,
    ...partitioned,
    ...stream.lookups.map((lookup) => lookup.field),
    ...parentPaths.map(topField),
    ...(stream.keyset ? [topField(stream.keyset.key)] : []),
    ...pageFieldsRead(stream),
  ])
}

export class RunTables {
  readonly spec: ConnectorSpec
  readonly scripts: StreamScripts
  readonly unloadableScripts: ReadonlyMap<string, string>
  readonly byName: Map<string, StreamSpec>
  readonly parentPaths: Map<string, string[]>
  readonly requests: SpecRequests
  readonly templates: TemplateRenderer
  readonly columnsByStream: Map<string, Record<string, ColumnType>>
  readonly fieldPaths: Map<string, Record<string, string[]>>
  readonly mappedFields: Map<string, string[]>
  readonly knownFields: Map<string, Set<string>>
  private readonly discoveredByStream = new Map<string, DiscoveredContext>()
  private readonly itemByStream = new Map<string, unknown>()
  private readonly sourceByStream = new Map<string, string>()
  private readonly namesByStream: Map<string, string[]>

  constructor(base: StaticSpecTables) {
    this.spec = base.spec
    this.scripts = base.scripts
    this.unloadableScripts = base.unloadableScripts
    this.byName = new Map(base.byName)
    this.namesByStream = new Map(base.namesByStream)
    this.parentPaths = new Map(base.parentPaths)
    this.requests = base.requests
    this.templates = base.templates
    this.columnsByStream = new Map(base.columnsByStream)
    this.fieldPaths = new Map(base.fieldPaths)
    this.mappedFields = new Map(base.mappedFields)
    this.knownFields = new Map(base.knownFields)
  }

  registerStream(
    stream: StreamSpec,
    options: { discovered?: DiscoveredContext; item?: unknown; source?: string } = {},
  ) {
    const partitioned = this.namesByStream.get(stream.name) ?? partitionNames(this.spec, stream)
    const fieldPaths = computeFieldPaths(stream, partitioned)
    const mappedFields = computeMappedFields(stream, fieldPaths)
    const parentPaths = this.parentPaths.get(stream.name) ?? []
    this.byName.set(stream.name, stream)
    this.namesByStream.set(stream.name, partitioned)
    this.columnsByStream.set(stream.name, streamColumns(this.spec, stream))
    this.fieldPaths.set(stream.name, fieldPaths)
    this.mappedFields.set(stream.name, mappedFields)
    this.knownFields.set(stream.name, computeKnownFields(stream, mappedFields, partitioned, parentPaths))
    if (options.discovered) this.discoveredByStream.set(stream.name, options.discovered)
    if (options.item !== undefined) this.itemByStream.set(stream.name, options.item)
    if (options.source !== undefined) this.sourceByStream.set(stream.name, options.source)
  }

  scopeOf(streamName: string, extra: Omit<RequestScope, 'discovered' | 'item'> = {}): RequestScope {
    const discovered = this.discoveredByStream.get(streamName)
    const item = this.itemByStream.get(streamName)
    return {
      ...extra,
      ...(discovered ? { discovered } : {}),
      ...(item !== undefined ? { item } : {}),
    }
  }

  itemOf(streamName: string): unknown {
    return this.itemByStream.get(streamName)
  }

  sourceOf(streamName: string): string | undefined {
    return this.sourceByStream.get(streamName)
  }
}
