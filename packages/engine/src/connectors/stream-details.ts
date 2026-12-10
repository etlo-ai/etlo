import {
  columnName,
  syncedStreams,
  type ColumnType,
  type ConnectorSpec,
  type JsonSchemaProperty,
  type SpecFacts,
} from '@etlo/connector-sdk'

export interface StreamColumnDetail {
  name: string
  type: ColumnType
  role: 'pk' | 'cursor' | 'fk' | null
  description: string | null
}

export interface StreamChildTableDetail {
  name: string
  parentKey: string[]
  columns: StreamColumnDetail[]
}

export interface StreamTableDetail {
  columns: StreamColumnDetail[]
  childTables: StreamChildTableDetail[]
  cursorColumn: string | null
}

const wordOf = (field: string, property: JsonSchemaProperty) =>
  columnName(typeof property.singular === 'string' ? property.singular : field)

function collectDescriptions(
  properties: Record<string, JsonSchemaProperty>,
  prefix: string,
  target: Map<string, string>,
) {
  for (const [key, property] of Object.entries(properties)) {
    const col = prefix ? `${prefix}_${columnName(key)}` : columnName(key)
    if (property.description) target.set(col, property.description)
    if (property.properties) {
      const nested = prefix ? `${prefix}_${wordOf(key, property)}` : wordOf(key, property)
      collectDescriptions(property.properties, nested, target)
    }
  }
}

function childColumnDescriptions(property: JsonSchemaProperty | undefined): Map<string, string> {
  const descriptions = new Map<string, string>()
  const items = property?.items
  if (!items) return descriptions
  if (items.properties) {
    collectDescriptions(items.properties, '', descriptions)
    return descriptions
  }
  const valueDesc = items.description ?? property.description
  if (valueDesc) descriptions.set('value', valueDesc)
  return descriptions
}

export function streamDetailsByName(
  spec: ConnectorSpec,
  facts: SpecFacts,
): Record<string, StreamTableDetail> {
  const layouts = new Map(facts.streams.map(({ stream, layout }) => [stream.name, layout]))
  const details: Record<string, StreamTableDetail> = {}

  for (const streamSpec of syncedStreams(spec)) {
    const layout = layouts.get(streamSpec.name)
    if (!layout) continue

    const descriptions = new Map<string, string>()
    collectDescriptions(streamSpec.schema.properties, '', descriptions)

    const primaryKeys = new Set(layout.table.primaryKey)
    const cursorColumn = streamSpec.incremental?.cursorField
      ? (layout.column(streamSpec.incremental.cursorField) ?? null)
      : null

    const columns: StreamColumnDetail[] = Object.entries(layout.table.columns).map(([name, type]) => ({
      name,
      type,
      role: primaryKeys.has(name) ? 'pk' : name === cursorColumn ? 'cursor' : null,
      description: descriptions.get(name) ?? null,
    }))

    const childTables: StreamChildTableDetail[] = layout.children.map((child) => {
      const childPks = new Set(child.primaryKey)
      const childFks = new Set(child.parentKey)
      const childDescriptions = childColumnDescriptions(streamSpec.schema.properties[child.field])
      return {
        name: child.name,
        parentKey: child.parentKey,
        columns: Object.entries(child.columns).map(([name, type]) => ({
          name,
          type,
          role: childPks.has(name) ? 'pk' : childFks.has(name) ? 'fk' : null,
          description: childDescriptions.get(name) ?? null,
        })),
      }
    })

    details[streamSpec.name] = { columns, childTables, cursorColumn }
  }

  return details
}
