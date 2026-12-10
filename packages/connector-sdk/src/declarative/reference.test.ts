import { expect, test } from 'bun:test'
import { parseConnectorSpec } from './interpreter.ts'
import { EXPRESSION_FUNCTIONS } from './expression-functions.ts'
import {
  COLUMNAR_EXAMPLE,
  connectorFormat,
  connectorReference,
  connectorSpecJsonSchema,
  DYNAMIC_SCHEMA_CRM_EXAMPLE_SPEC,
  EXAMPLE_SPEC,
  EXPORT_EXAMPLE_SPEC,
  FILE_EXAMPLE_SPEC,
  GRAPHQL_EXAMPLE_SPEC,
  PAGE_EXTRACTION_EXAMPLE_SPEC,
  RECORDS_EXAMPLES,
  REPORT_BUILDER_EXAMPLE_SPEC,
  SCHEMA_EVOLVE_EXAMPLE_SPEC,
  SEARCH_EXAMPLE_STREAM,
  STREAM_SCRIPT_EXAMPLE,
} from './reference.ts'

const CONNECTOR_FORMAT = connectorFormat()
const CONNECTOR_REFERENCE = connectorReference()

type Schema = Record<string, unknown> & {
  properties?: Record<string, Schema>
  oneOf?: Schema[]
  anyOf?: Schema[]
  description?: string
}

const VARIANT_TAG_KEYS = new Set(['type', 'format'])

function discriminatorOf(schema: Schema): [string, unknown] | undefined {
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    if (VARIANT_TAG_KEYS.has(name) && property.const !== undefined) return [name, property.const]
  }
  return undefined
}

function undocumented(schema: Schema, path: string, out: string[] = []): string[] {
  const variants = schema.oneOf ?? schema.anyOf
  for (const [i, variant] of (variants ?? []).entries()) {
    const [key, tag] = discriminatorOf(variant) ?? []
    if (tag !== undefined && !variant.description) out.push(`${path} (${key} "${String(tag)}")`)
    undocumented(variant, `${path}[${i}]`, out)
  }
  for (const [name, property] of Object.entries(schema.properties ?? {})) {
    const discriminator = VARIANT_TAG_KEYS.has(name) && property.const !== undefined
    if (!discriminator && !property.description && !property.$ref) out.push(`${path}.${name}`)
    undocumented(property, `${path}.${name}`, out)
  }
  return out
}

test('every part of the connector format and every expression function is described', () => {
  const schema = connectorSpecJsonSchema()
  const defs = (schema.$defs ?? {}) as Record<string, Schema>
  const withoutDescribeInSpecTs = Object.entries(defs).flatMap(([name, def]) => [
    ...(def.description ? [] : [name]),
    ...undocumented(def, name),
  ])
  expect(withoutDescribeInSpecTs).toEqual([])
  for (const fn of EXPRESSION_FUNCTIONS) expect(fn.description).not.toBe('')
})

test('the core and topics together document every component and field of the format once', () => {
  const schema = connectorSpecJsonSchema()
  const defs = (schema.$defs ?? {}) as Record<string, Schema>
  const parts = [CONNECTOR_REFERENCE.core, ...CONNECTOR_REFERENCE.topics.map((topic) => topic.text)]
  const missing = Object.entries(defs).flatMap(([name, def]) => {
    const holding = parts.filter((part) => part.startsWith(`${name}: `) || part.includes(`\n${name}: `))
    if (holding.length !== 1) return [`${name} in ${holding.length} parts`]
    const variants = def.oneOf ?? def.anyOf ?? []
    const lines = [def, ...variants].flatMap((s) =>
      Object.entries(s.properties ?? {}).map(([field, property]) =>
        s !== def && VARIANT_TAG_KEYS.has(field) && property.const !== undefined
          ? `- ${field} ${JSON.stringify(property.const)}:`
          : `- ${field} (`,
      ),
    )
    return lines.filter((line) => !holding[0]!.includes(line)).map((line) => `${name}: ${line}`)
  })
  expect(missing).toEqual([])
  for (const topic of CONNECTOR_REFERENCE.topics) expect(topic.about).not.toBe('')
  expect(CONNECTOR_FORMAT).toBe(parts.join('\n\n'))
})

test('every worked example in the reference parses cleanly', () => {
  const searchSpec = {
    ...GRAPHQL_EXAMPLE_SPEC,
    hosts: ['api.hubapi.com'],
    baseUrl: 'https://api.hubapi.com',
    streams: [SEARCH_EXAMPLE_STREAM],
  }
  for (const spec of [
    EXAMPLE_SPEC,
    GRAPHQL_EXAMPLE_SPEC,
    searchSpec,
    FILE_EXAMPLE_SPEC,
    EXPORT_EXAMPLE_SPEC,
    PAGE_EXTRACTION_EXAMPLE_SPEC,
    DYNAMIC_SCHEMA_CRM_EXAMPLE_SPEC,
    SCHEMA_EVOLVE_EXAMPLE_SPEC,
    REPORT_BUILDER_EXAMPLE_SPEC,
  ]) {
    expect(parseConnectorSpec(spec)).toHaveProperty('spec')
  }
  const scriptParsed = parseConnectorSpec(STREAM_SCRIPT_EXAMPLE.spec, {
    'report_row.js': STREAM_SCRIPT_EXAMPLE.script,
  })
  expect('problems' in scriptParsed ? scriptParsed.problems : []).toEqual([])
  expect(Object.keys(RECORDS_EXAMPLES).length).toBeGreaterThan(0)
  expect(COLUMNAR_EXAMPLE.stream.columnar.names.length).toBeGreaterThan(0)
})
