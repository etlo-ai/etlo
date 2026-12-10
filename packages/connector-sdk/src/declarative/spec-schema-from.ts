import { z } from 'zod'
import { id, text } from './spec-primitives.ts'

export const SCHEMA_FROM_TYPE_KINDS = [
  'string',
  'integer',
  'number',
  'boolean',
  'date-time',
  'date',
  'object',
  'array',
] as const

export type SchemaFromTypeKind = (typeof SCHEMA_FROM_TYPE_KINDS)[number]

const jsonType = z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'])

const schemaFromTypeObjectSchema = z.object({
  type: z
    .union([jsonType, z.array(jsonType).min(1)])
    .describe('JSON Schema type, e.g. "string", "integer", "number", "boolean", "object" or "array".'),
  format: z
    .string()
    .optional()
    .describe('Optional JSON Schema format on a string: "date-time" for TIMESTAMP, "date" for DATE.'),
})

const schemaFromTypeValueSchema = z.union([
  z
    .enum(SCHEMA_FROM_TYPE_KINDS)
    .describe('Etlo type shorthand: string, integer, number, boolean, date-time, date, object or array.'),
  schemaFromTypeObjectSchema,
])

export type SchemaFromTypeValue = z.infer<typeof schemaFromTypeValueSchema>

export const schemaFromSchema = z
  .object({
    stream: id(
      'Hidden metadata stream whose records describe the columns of this stream, e.g. contact_property.',
    ).optional(),
    from: text(
      'One {{ }} expression reading config (and item inside a stream template; never secrets) that returns the items ' +
        'describing this stream\'s columns, e.g. "{{ config.metrics }}" or "{{ $append(item.dimensions, item.metrics) }}". ' +
        'Use stream or from, not both.',
    ).optional(),
    partition: z
      .record(z.string(), z.string())
      .optional()
      .describe(
        'Optional partition values passed when reading schemaFrom.stream (templates over config and, inside a stream ' +
          'template, item; never secrets), e.g. { "object": "contacts" } or { "object": "{{ item.objectTypeId }}" }.',
      ),
    name: text(
      'Template over each metadata item (record) giving its source field name, e.g. "{{ record.name }}" or ' +
        '"{{ record }}". Normalized to snake_case and pinned across syncs.',
    ),
    path: text(
      'Optional template over each metadata item giving the dot path in each data record where its value lives, ' +
        'e.g. "properties.{{ record.name }}". Defaults to the extracted source name.',
    ).optional(),
    type: text(
      'Optional template over each metadata item giving its API type string or Etlo type kind, e.g. ' +
        '"{{ record.type }}" or "number". Looked up in typeMap first, then accepted as an Etlo type kind, ' +
        'falling back to defaultType.',
    ).optional(),
    typeMap: z
      .record(z.string(), schemaFromTypeValueSchema)
      .optional()
      .describe(
        'Lookup table mapping API type strings (e.g. "datetime", "enumeration", "number") to an Etlo type kind ' +
          'or { type, format } schema.',
      ),
    defaultType: schemaFromTypeValueSchema
      .default('string')
      .describe(
        'Fallback type when a metadata item has no type or its type is not in typeMap. Default "string".',
      ),
    description: text(
      'Optional template over each metadata item giving the column description, e.g. "{{ record.label }}".',
    ).optional(),
  })
  .meta({
    id: 'SchemaFrom',
    description:
      'Discovers columns at sync time from a hidden metadata stream or a config expression (HTTP transport only). ' +
      'Discovered columns merge onto static schema.properties (static wins on conflicts), stay pinned across ' +
      'syncs via landed names, default to onShapeChange "read-again", and expose discovered.fields to request ' +
      'templates and stream scripts.',
  })

export type SchemaFromSpec = z.infer<typeof schemaFromSchema>
