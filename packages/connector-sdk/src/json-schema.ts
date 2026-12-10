import { z } from 'zod'
import { columnType, inferSchema } from './column-type.ts'
import type { ColumnType, JsonSchemaProperty, StreamJsonSchema } from './connector.ts'

export { columnType, inferSchema }

const jsonType = z.enum(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null'])

const jsonSchemaPropertySchema: z.ZodType<JsonSchemaProperty> = z
  .lazy(() =>
    z
      .object({
        type: z
          .union([jsonType, z.array(jsonType).min(1)])
          .describe('A JSON type, or a list such as ["null", "string"] for a nullable field.'),
        format: z
          .string()
          .optional()
          .describe('"date-time" or "date" on a string makes a TIMESTAMP or DATE column.'),
        description: z.string().optional().describe('What the field means.'),
        properties: z
          .record(z.string(), jsonSchemaPropertySchema)
          .optional()
          .describe(
            'Fields of an object: each becomes a column <field>_<key> (nested objects too, three levels deep). ' +
              'An object without properties stays JSON.',
          ),
        items: jsonSchemaPropertySchema
          .optional()
          .describe(
            'Item schema of an array. Items that are objects with listed properties, or plain values, land in a child ' +
              'table <stream>_<singular> (stream needs a primaryKey); anything else stays JSON.',
          ),
        singular: z
          .string()
          .optional()
          .describe(
            "This field's name in the singular, since the runtime never inflects words: an object's columns take it " +
              'as prefix (properties, singular "property" → property_amount), an array\'s child table as suffix ' +
              '(labels, singular "label" → issue_label). Without it the field\'s own name is used.',
          ),
      })
      .passthrough(),
  )
  .meta({ id: 'JsonSchemaProperty', description: 'One field of a record, in JSON Schema.' })

interface StreamJsonSchemaInput {
  $schema?: string
  type?: 'object'
  properties: Record<string, unknown>
  required?: string[]
  [key: string]: unknown
}

export const streamJsonSchema: z.ZodType<StreamJsonSchema, StreamJsonSchemaInput> = z
  .object({
    $schema: z.string().optional().describe('Ignored; allowed so a JSON Schema can be pasted as is.'),
    type: z.literal('object').default('object').describe('Always "object".'),
    properties: z
      .record(z.string(), jsonSchemaPropertySchema)
      .describe(
        'Field name → JSON Schema property. Each becomes a snake_case column (updatedAt → updated_at): string → VARCHAR, ' +
          'string with format date-time → TIMESTAMP, format date → DATE, integer → BIGINT, number → DOUBLE, boolean → ' +
          'BOOLEAN. Objects with properties are flattened into columns, arrays of items into child tables; others are JSON. ' +
          'An integer past 2^53 (a snowflake id) arrives as a string of its digits, since a JSON number would round ' +
          'it: declare it integer, which types it exactly; in a JSON column it stays a string.',
      ),
    required: z.array(z.string()).optional().describe('Ignored: every column is nullable.'),
  })
  .passthrough()
  .meta({
    id: 'RecordSchema',
    description:
      "JSON Schema of one record (a subset of it). Its properties become the table's columns, and arrays " +
      'of items child tables.',
  })

export function columnTypes(schema: StreamJsonSchema): Record<string, ColumnType> {
  return Object.fromEntries(
    Object.entries(schema.properties).map(([name, property]) => [name, columnType(property)]),
  )
}
