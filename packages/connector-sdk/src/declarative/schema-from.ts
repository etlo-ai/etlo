import type {
  ColumnType,
  ConnectorContext,
  JsonSchemaProperty,
  LandedName,
  LandedNames,
  Partition,
  StreamSchema,
} from '../connector.ts'
import { columnType } from '../json-schema.ts'
import { formatClashNote, pinWarehouseNames, secretNamed } from '../landed-names.ts'
import { columnName } from '../normalize.ts'
import { isPartitionValue } from './page-records.ts'
import { partitionKey, partitionNames } from './partitions.ts'
import type { PageReader } from './read-run-pages.ts'
import type { PartitionResolver } from './read-run-partitions.ts'
import {
  streamColumns,
  streamSchemaOf,
  type DiscoveredContext,
  type DiscoveredField,
  type RunTables,
} from './run-tables.ts'
import { EXTRA_COLUMN } from './schema-drift.ts'
import {
  SCHEMA_FROM_TYPE_KINDS,
  schemaDriftOf,
  type SchemaFromSpec,
  type SchemaFromTypeKind,
  type SchemaFromTypeValue,
  type StreamSpec,
} from './spec.ts'

export interface ResolvedStream {
  stream: StreamSpec
  schema: StreamSchema
  discovered: DiscoveredContext
}

export interface ResolveStreamOptions {
  sourceStream?: string
  defaultSelected?: boolean
}

interface MetadataItem {
  record: unknown
  partition: Partition
}

interface ExtractedField {
  source: string
  path: string
  property: JsonSchemaProperty
}

const KIND_SET = new Set<string>(SCHEMA_FROM_TYPE_KINDS)

function isTypeKind(value: string): value is SchemaFromTypeKind {
  return KIND_SET.has(value)
}

function isTypeObject(value: unknown): value is Extract<SchemaFromTypeValue, { type: unknown }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const type = (value as { type?: unknown }).type
  return typeof type === 'string' || (Array.isArray(type) && type.length > 0)
}

function propertyFromValue(value: SchemaFromTypeValue, description?: string): JsonSchemaProperty {
  const note = description ? { description } : {}
  if (typeof value !== 'string') {
    const types = Array.isArray(value.type) ? value.type : [value.type]
    const nullable = types.includes('null') ? types : (['null', ...types] as JsonSchemaProperty['type'])
    return { type: nullable, ...(value.format ? { format: value.format } : {}), ...note }
  }
  switch (value) {
    case 'date-time':
      return { type: ['null', 'string'], format: 'date-time', ...note }
    case 'date':
      return { type: ['null', 'string'], format: 'date', ...note }
    case 'string':
    case 'integer':
    case 'number':
    case 'boolean':
    case 'object':
    case 'array':
      return { type: ['null', value], ...note }
  }
}

function resolvedProperty(
  rawType: unknown,
  schemaFrom: SchemaFromSpec,
  description?: string,
): JsonSchemaProperty {
  if (isTypeObject(rawType)) return propertyFromValue(rawType, description)
  if (typeof rawType === 'string' && rawType !== '') {
    const mapped =
      schemaFrom.typeMap && Object.hasOwn(schemaFrom.typeMap, rawType)
        ? schemaFrom.typeMap[rawType]
        : undefined
    if (mapped !== undefined) return propertyFromValue(mapped, description)
    if (isTypeKind(rawType)) return propertyFromValue(rawType, description)
  }
  return propertyFromValue(schemaFrom.defaultType, description)
}

function refuseSecretNames(streamName: string, names: readonly string[], secrets: Record<string, string>) {
  const leaked = secretNamed(names, secrets)
  if (leaked.length === 0) return
  throw new Error(
    `streams.${streamName}: schemaFrom discovered a column named with one of the source's secret values (${leaked.join(', ')}), ` +
      'so the run reads nothing rather than store or show it.',
  )
}

function staticColumnMap(tables: RunTables, stream: StreamSpec) {
  const byColumn = new Map<string, { key: string; type: ColumnType }>()
  for (const [key, property] of Object.entries(stream.schema.properties)) {
    byColumn.set(columnName(key), { key, type: columnType(property) })
  }
  for (const name of partitionNames(tables.spec, stream)) {
    const col = columnName(name)
    if (!byColumn.has(col)) byColumn.set(col, { key: name, type: 'VARCHAR' })
  }
  return byColumn
}

function mappedPathsOf(stream: StreamSpec, key: string): string[] {
  const mapped = stream.fields[key]
  if (mapped === undefined) return []
  return Array.isArray(mapped) ? mapped : [mapped]
}

function mappedStaticByPath(
  stream: StreamSpec,
  staticByColumn: ReadonlyMap<string, { key: string; type: ColumnType }>,
) {
  const byPath = new Map<string, { column: string; type: ColumnType }>()
  for (const [col, { key, type }] of staticByColumn) {
    for (const path of mappedPathsOf(stream, key)) {
      if (!byPath.has(path)) byPath.set(path, { column: col, type })
    }
  }
  return byPath
}

function matchedStaticSources(
  extracted: readonly ExtractedField[],
  stream: StreamSpec,
  staticByColumn: ReadonlyMap<string, { key: string; type: ColumnType }>,
) {
  const matchedSources = new Map<string, { column: string; type: ColumnType }>()
  const claimedStatic = new Set<string>()
  const byMappedPath = mappedStaticByPath(stream, staticByColumn)
  for (const item of extracted) {
    const exactCol = columnName(item.source)
    const exact = staticByColumn.get(exactCol)
    if (exact && exact.key === item.source && !claimedStatic.has(exactCol)) {
      claimedStatic.add(exactCol)
      matchedSources.set(item.source, { column: exactCol, type: exact.type })
      continue
    }
    const mapped = byMappedPath.get(item.path)
    if (mapped && !claimedStatic.has(mapped.column)) {
      claimedStatic.add(mapped.column)
      matchedSources.set(item.source, mapped)
    }
  }
  return matchedSources
}

function resolvedColumnName(name: string, columns: Record<string, ColumnType>) {
  if (Object.hasOwn(columns, name)) return name
  const normalized = columnName(name)
  return Object.hasOwn(columns, normalized) ? normalized : undefined
}

function availableColumnsNote(columns: Record<string, ColumnType>) {
  const names = Object.keys(columns)
  return names.length > 0 ? ` (discovered/declared: ${names.slice(0, 20).join(', ')})` : ''
}

function validateIncrementalCursor(
  where: string,
  incremental: StreamSpec['incremental'],
  columns: Record<string, ColumnType>,
) {
  if (!incremental) return undefined
  const cursor = resolvedColumnName(incremental.cursorField, columns)
  if (!cursor) {
    throw new Error(
      `${where}: incremental.cursorField "${incremental.cursorField}" is not in the discovered or declared schema` +
        `${availableColumnsNote(columns)}; check incremental.cursorField, schemaFrom, or declare it in schema.properties`,
    )
  }
  const type = columns[cursor]
  if (type !== 'TIMESTAMP' && type !== 'BIGINT') {
    throw new Error(
      `${where}: incremental.cursorField "${incremental.cursorField}" resolved as ${type}, ` +
        'but must be an integer or date-time column in the discovered or declared schema; check schemaFrom.typeMap or declare it in schema.properties',
    )
  }
  return cursor === incremental.cursorField ? incremental : { ...incremental, cursorField: cursor }
}

function validateColumnMaps(
  where: string,
  kind: 'fields' | 'computed',
  map: Record<string, unknown>,
  columns: Record<string, ColumnType>,
) {
  for (const field of Object.keys(map)) {
    if (!resolvedColumnName(field, columns)) {
      throw new Error(`${where}: ${kind}.${field} is not in the discovered or declared columns`)
    }
  }
}

function propertyTypes(property: JsonSchemaProperty | undefined) {
  if (!property) return []
  return Array.isArray(property.type) ? property.type : [property.type]
}

function validateLookups(where: string, stream: StreamSpec) {
  for (const lookup of stream.lookups) {
    if (!propertyTypes(stream.schema.properties[lookup.field]).includes('array')) {
      throw new Error(
        `${where}: lookups.${lookup.field} must be in the discovered or declared schema with type "array"`,
      )
    }
  }
}

function validateDiscoveredStream(tables: RunTables, stream: StreamSpec) {
  const where = `streams.${stream.name}`
  const columns = streamColumns(tables.spec, stream)
  if (Object.keys(columns).length === 0 && schemaDriftOf(stream) !== 'evolve') {
    throw new Error(
      `${where}: schemaFrom discovered no columns and schema.properties is empty; check the metadata source or ` +
        'declare base columns in schema.properties',
    )
  }
  const primaryKey = stream.primaryKey.map((key) => {
    const found = resolvedColumnName(key, columns)
    if (!found) {
      throw new Error(
        `${where}: primary key "${key}" is not in the discovered or declared columns${availableColumnsNote(columns)}; ` +
          'check primaryKey, schemaFrom, or declare it in schema.properties',
      )
    }
    return found
  })
  const incremental = validateIncrementalCursor(where, stream.incremental, columns)
  validateColumnMaps(where, 'fields', stream.fields, columns)
  validateColumnMaps(where, 'computed', stream.computed, columns)
  validateLookups(where, stream)
  return { ...stream, primaryKey, incremental }
}

function applyDynamicColumns(
  stream: StreamSpec,
  dynamic: readonly ExtractedField[],
  pinnedNames: readonly string[],
) {
  const properties: Record<string, JsonSchemaProperty> = { ...stream.schema.properties }
  const fields: StreamSpec['fields'] = { ...stream.fields }
  const columnSources: Record<string, string> = {}
  const dynamicBySource = new Map<string, DiscoveredField>()
  for (const [i, item] of dynamic.entries()) {
    const column = pinnedNames[i]
    if (!column) continue
    properties[column] = item.property
    columnSources[column] = item.source
    const canMap = !Object.hasOwn(fields, column) && !Object.hasOwn(stream.computed, column)
    if (canMap && item.path !== column) fields[column] = item.path
    dynamicBySource.set(item.source, { source: item.source, column, type: columnType(item.property) })
  }
  return { properties, fields, columnSources, dynamicBySource }
}

function orderedDiscoveredFields(
  extracted: readonly ExtractedField[],
  matchedStatic: ReadonlyMap<string, { column: string; type: ColumnType }>,
  dynamicBySource: ReadonlyMap<string, DiscoveredField>,
) {
  const discovered: DiscoveredField[] = []
  for (const { source } of extracted) {
    const fromStatic = matchedStatic.get(source)
    if (fromStatic) {
      discovered.push({ source, column: fromStatic.column, type: fromStatic.type })
      continue
    }
    const fromDynamic = dynamicBySource.get(source)
    if (fromDynamic) discovered.push(fromDynamic)
  }
  return discovered
}

function landedColumnsFor(
  streamName: string,
  sourceStream: string | undefined,
  landed: readonly LandedNames[],
): LandedName[] {
  const match = landed.find(
    (entry) =>
      (sourceStream !== undefined && entry.source === sourceStream) ||
      entry.source === streamName ||
      entry.name === streamName,
  )
  return match ? match.columns : []
}

export class SchemaFromResolver {
  private readonly metadataCache = new Map<string, Promise<MetadataItem[]>>()
  private readonly resolvedByStream = new Map<string, ResolvedStream>()

  constructor(
    private readonly tables: RunTables,
    private readonly ctx: ConnectorContext,
    private readonly pages: PageReader,
    private readonly partitions: PartitionResolver,
  ) {}

  cached(streamName: string): ResolvedStream | undefined {
    return this.resolvedByStream.get(streamName)
  }

  async resolve(
    stream: StreamSpec,
    landed: readonly LandedNames[],
    options: ResolveStreamOptions = {},
  ): Promise<ResolvedStream> {
    const existing = this.resolvedByStream.get(stream.name)
    if (existing) return existing
    const sourceStream = options.sourceStream ?? this.tables.sourceOf(stream.name)
    const schemaFrom = stream.schemaFrom
    if (!schemaFrom) {
      const resolved: ResolvedStream = {
        stream,
        schema: streamSchemaOf(this.tables.spec, stream, {
          ...(sourceStream ? { sourceNames: { stream: sourceStream, columnSources: {} } } : {}),
          ...(options.defaultSelected === false ? { defaultSelected: false } : {}),
        }),
        discovered: { fields: [] },
      }
      this.resolvedByStream.set(stream.name, resolved)
      return resolved
    }
    const item = this.tables.itemOf(stream.name)
    const items = await this.metadataItems(stream, schemaFrom, item)
    const extracted = await this.extractFields(stream, schemaFrom, items, item)
    refuseSecretNames(
      stream.name,
      extracted.map((field) => field.source),
      this.ctx.secrets,
    )
    const resolved = this.mergeStream(stream, extracted, landed, { ...options, sourceStream })
    this.tables.registerStream(resolved.stream, { discovered: resolved.discovered })
    this.resolvedByStream.set(stream.name, resolved)
    return resolved
  }

  private mergeStream(
    stream: StreamSpec,
    extracted: readonly ExtractedField[],
    landed: readonly LandedNames[],
    options: ResolveStreamOptions,
  ): ResolvedStream {
    const staticByColumn = staticColumnMap(this.tables, stream)
    const matchedStatic = matchedStaticSources(extracted, stream, staticByColumn)
    const dynamic = extracted.filter((item) => !matchedStatic.has(item.source))
    const reserved: LandedName[] = [...staticByColumn].map(([name, { key }]) => ({ name, source: key }))
    if (schemaDriftOf(stream) === 'keep') reserved.push({ name: EXTRA_COLUMN, source: EXTRA_COLUMN })
    const pinned = pinWarehouseNames(
      dynamic.map(({ source }) => ({ source })),
      landedColumnsFor(stream.name, options.sourceStream, landed),
      reserved,
    )
    refuseSecretNames(stream.name, pinned.names, this.ctx.secrets)
    for (const clash of pinned.clashes) {
      this.ctx.log(formatClashNote((sources) => `Columns ${sources} of streams.${stream.name}`, clash))
    }

    const { properties, fields, columnSources, dynamicBySource } = applyDynamicColumns(
      stream,
      dynamic,
      pinned.names,
    )
    const merged = validateDiscoveredStream(this.tables, {
      ...stream,
      fields,
      schema: { ...stream.schema, properties },
    })
    const discoveredFields = orderedDiscoveredFields(extracted, matchedStatic, dynamicBySource)
    const schema = streamSchemaOf(this.tables.spec, merged, {
      onShapeChange: 'read-again',
      sourceNames: { stream: options.sourceStream ?? stream.name, columnSources },
      ...(options.defaultSelected === false ? { defaultSelected: false } : {}),
    })
    return { stream: merged, schema, discovered: { fields: discoveredFields } }
  }

  private async metadataItems(
    stream: StreamSpec,
    schemaFrom: SchemaFromSpec,
    templateItem: unknown,
  ): Promise<MetadataItem[]> {
    if (schemaFrom.from !== undefined) {
      return this.configMetadataItems(stream, schemaFrom.from, templateItem)
    }
    if (schemaFrom.stream !== undefined) {
      return this.streamMetadataItems(stream, schemaFrom.stream, schemaFrom.partition, templateItem)
    }
    return []
  }

  private async configMetadataItems(
    stream: StreamSpec,
    expression: string,
    templateItem: unknown,
  ): Promise<MetadataItem[]> {
    const { templates } = this.tables
    const value = await templates.compute(
      expression,
      `streams.${stream.name}.schemaFrom.from`,
      templates.input(this.ctx, {}, templateItem === undefined ? undefined : { item: templateItem }),
    )
    if (value === undefined || value === null) return []
    const list = Array.isArray(value) ? value : [value]
    return list.map((record) => ({ record, partition: {} }))
  }

  private async streamMetadataItems(
    stream: StreamSpec,
    metadataStreamName: string,
    partitionTemplates: Record<string, string> | undefined,
    templateItem: unknown,
  ): Promise<MetadataItem[]> {
    const metadata = this.tables.byName.get(metadataStreamName)
    if (!metadata) {
      throw new Error(`streams.${stream.name}: schemaFrom.stream "${metadataStreamName}" isn't in this spec`)
    }
    const fixedPartition = partitionTemplates
      ? await this.renderPartition(stream.name, partitionTemplates, templateItem)
      : undefined
    const cacheKey = fixedPartition
      ? `${metadataStreamName}:${partitionKey(fixedPartition)}`
      : `${metadataStreamName}:*`
    let pending = this.metadataCache.get(cacheKey)
    if (!pending) {
      pending = this.readMetadataStream(metadata, fixedPartition)
      this.metadataCache.set(cacheKey, pending)
    }
    return pending
  }

  private async renderPartition(
    streamName: string,
    templatesMap: Record<string, string>,
    templateItem: unknown,
  ): Promise<Partition> {
    const rendered: Partition = {}
    const context = templateItem === undefined ? undefined : { item: templateItem }
    for (const [key, template] of Object.entries(templatesMap)) {
      const value = await this.tables.templates.value(
        template,
        `streams.${streamName}.schemaFrom.partition.${key}`,
        this.ctx,
        {},
        context,
      )
      if (!isPartitionValue(value)) {
        throw new Error(`streams.${streamName}.schemaFrom.partition.${key} gave no value`)
      }
      rendered[key] = value
    }
    return rendered
  }

  private async readMetadataStream(
    metadata: StreamSpec,
    fixedPartition: Partition | undefined,
  ): Promise<MetadataItem[]> {
    const parts = fixedPartition
      ? [fixedPartition]
      : (await this.partitions.partitionsOf(metadata)).partitions
    const items: MetadataItem[] = []
    for (const partition of parts) {
      const pages = this.pages.readPages(metadata, partition, {
        collect: (records) => {
          for (const record of records) items.push({ record, partition })
        },
        lookups: 'all',
      })
      for await (const _ of pages) {
      }
    }
    return items
  }

  private async extractFields(
    stream: StreamSpec,
    schemaFrom: SchemaFromSpec,
    items: readonly MetadataItem[],
    templateItem: unknown,
  ): Promise<ExtractedField[]> {
    const where = `streams.${stream.name}.schemaFrom`
    const seen = new Set<string>()
    const extracted: ExtractedField[] = []
    for (const item of items) {
      const field = await this.extractOneField(schemaFrom, item, where, seen, templateItem)
      if (field) extracted.push(field)
    }
    return extracted
  }

  private async extractOneField(
    schemaFrom: SchemaFromSpec,
    { record, partition }: MetadataItem,
    where: string,
    seen: Set<string>,
    templateItem: unknown,
  ): Promise<ExtractedField | null> {
    const { templates } = this.tables
    const input = templates.recordInput(this.ctx, { partition, record, item: templateItem })
    const rawName = await templates.compute(schemaFrom.name, `${where}.name`, input)
    if (!isPartitionValue(rawName)) return null
    const source = String(rawName)
    if (seen.has(source)) return null
    seen.add(source)
    const path = (await this.optionalTextField(schemaFrom.path, `${where}.path`, input)) ?? source
    const rawType = schemaFrom.type
      ? await templates.compute(schemaFrom.type, `${where}.type`, input)
      : undefined
    const description = await this.optionalTextField(schemaFrom.description, `${where}.description`, input)
    return { source, path, property: resolvedProperty(rawType, schemaFrom, description) }
  }

  private async optionalTextField(
    template: string | undefined,
    where: string,
    input: ReturnType<RunTables['templates']['recordInput']>,
  ): Promise<string | undefined> {
    if (!template) return undefined
    const value = await this.tables.templates.compute(template, where, input)
    return typeof value === 'string' && value !== '' ? value : undefined
  }
}
