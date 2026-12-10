import type { ColumnType, JsonSchemaProperty, JsonSchemaType } from './connector.ts'

export function columnType(property: JsonSchemaProperty): ColumnType {
  const types = (Array.isArray(property.type) ? property.type : [property.type]).filter((t) => t !== 'null')
  if (types.length !== 1) return types.includes('object') || types.includes('array') ? 'JSON' : 'VARCHAR'
  switch (types[0]) {
    case 'string':
      if (property.format === 'date-time') return 'TIMESTAMP'
      if (property.format === 'date') return 'DATE'
      return 'VARCHAR'
    case 'integer':
      return 'BIGINT'
    case 'number':
      return 'DOUBLE'
    case 'boolean':
      return 'BOOLEAN'
    case 'object':
    case 'array':
    case undefined:
    default:
      return 'JSON'
  }
}

const ISO_DATE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

interface SchemaSamples {
  types: Set<JsonSchemaType>
  strings: string[]
  objects: Record<string, unknown>[]
  items: unknown[]
}

function addSample(samples: SchemaSamples, value: unknown) {
  if (value === null || value === undefined) {
    samples.types.add('null')
  } else if (typeof value === 'boolean') {
    samples.types.add('boolean')
  } else if (typeof value === 'number') {
    samples.types.add(Number.isInteger(value) ? 'integer' : 'number')
  } else if (typeof value === 'string') {
    samples.types.add('string')
    samples.strings.push(value)
  } else if (Array.isArray(value)) {
    samples.types.add('array')
    samples.items.push(...value)
  } else {
    samples.types.add('object')
    samples.objects.push(value as Record<string, unknown>)
  }
}

function collectSamples(values: unknown[]): SchemaSamples {
  const samples: SchemaSamples = { types: new Set(), strings: [], objects: [], items: [] }
  for (const value of values) addSample(samples, value)
  if (samples.types.has('integer') && samples.types.has('number')) samples.types.delete('integer')
  return samples
}

function propertyTypeOf(types: Set<JsonSchemaType>): JsonSchemaProperty['type'] {
  const nonNull = [...types].filter((t) => t !== 'null')
  const [onlyNonNull] = nonNull
  if (types.has('null') || onlyNonNull === undefined) {
    return ['null', ...(nonNull.length > 0 ? nonNull : ['string' as const])]
  }
  return nonNull.length === 1 ? onlyNonNull : nonNull
}

function stringFormatOf(types: Set<JsonSchemaType>, strings: string[]): string | undefined {
  const nonNull = [...types].filter((t) => t !== 'null')
  if (nonNull.length !== 1 || nonNull[0] !== 'string' || strings.length === 0) return undefined
  if (strings.every((s) => ISO_DATE_TIME.test(s))) return 'date-time'
  if (strings.every((s) => ISO_DATE.test(s))) return 'date'
  return undefined
}

export function inferSchema(values: unknown[], depth = 0): JsonSchemaProperty {
  const { types, strings, objects, items } = collectSamples(values)
  const property: JsonSchemaProperty = { type: propertyTypeOf(types) }
  const format = stringFormatOf(types, strings)
  if (format) property.format = format
  if (objects.length > 0 && depth < 3) {
    const keys = [...new Set(objects.flatMap((o) => Object.keys(o)))]
    property.properties = Object.fromEntries(
      keys.map((key) => [
        key,
        inferSchema(
          objects.map((o) => o[key]),
          depth + 1,
        ),
      ]),
    )
  }
  if (items.length > 0 && depth < 3) property.items = inferSchema(items, depth + 1)
  return property
}
