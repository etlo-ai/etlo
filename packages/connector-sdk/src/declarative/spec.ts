import { z } from 'zod'
import { authSchema } from './spec-auth.ts'
import { browserSchema } from './spec-browser.ts'
import { rateLimitSchema, responseRuleSchema, templates, text } from './spec-primitives.ts'
import {
  accountSchema,
  changeNoteSchema,
  configFieldSchema,
  CONNECTOR_CATEGORIES,
  iconSchema,
  setupSchema,
} from './spec-setup.ts'
import { streamTemplateSchema } from './spec-stream-templates.ts'
import { streamSchema, type StreamSpec } from './spec-streams.ts'

export { DEFAULT_MAX_PARTITIONS, PARTITION_LIMIT } from './spec-partitions.ts'
export {
  MAX_EXPORT_TIMEOUT_MS,
  type ExportJobSpec,
  type ExportRequestSpec,
  type ExportStatusValues,
} from './spec-export.ts'
export {
  FILE_PAGE_LINES,
  MAX_FILE_LINE_MB,
  MAX_ZIP_COMPRESSED_GB,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_UNCOMPRESSED_GB,
} from './spec-records.ts'
export { CONNECTOR_CATEGORIES } from './spec-setup.ts'
export {
  SCHEMA_FROM_TYPE_KINDS,
  type SchemaFromSpec,
  type SchemaFromTypeKind,
  type SchemaFromTypeValue,
} from './spec-schema-from.ts'
export {
  templateAsStream,
  templateDefaultSelected,
  type StreamTemplateSpec,
} from './spec-stream-templates.ts'
export { schemaDriftOf, type StreamSpec } from './spec-streams.ts'

const connectorId = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_]{0,62}$/, 'lowercase letters, digits and underscores')
  .describe('Connector id, e.g. github or 7shifts.')

const specFields = {
  id: connectorId,
  name: z.string().min(1).describe('Display name, e.g. GitHub.'),
  version: z.string().default('0.1.0').describe('Version of this spec.'),
  description: z
    .string()
    .default('')
    .describe(
      'What the connector syncs, in one short sentence of at most 140 characters, e.g. "Issues, pull requests ' +
        'and repository details from GitHub." It heads the add source form, so how syncs behave is left out; ' +
        'column descriptions say what readers of a column need to know.',
    ),
  icon: iconSchema.optional(),
  category: z
    .enum(CONNECTOR_CATEGORIES)
    .optional()
    .describe('What kind of tool the API belongs to, for browsing connectors in add source.'),
  setup: setupSchema.optional(),
  changeNotes: z
    .array(changeNoteSchema)
    .default([])
    .describe(
      'What each major version changed in the tables. A table or column may only go away or be renamed at a new ' +
        'major version with a note for it, which the first sync with that version shows.',
    ),
  hosts: z
    .array(z.string().min(1))
    .min(1)
    .describe(
      "Hosts the connector may call (subdomains included); every other request is refused. Must include baseUrl's host. " +
        'A host is allowed on every port, so an entry names none: login.example.com, not login.example.com:8443. ' +
        'When the host depends on the user, an entry is a template over config: under a fixed domain ' +
        '({{ config.subdomain }}.example.com, api.{{ config.region }}.example.com) it allows that one host under it; ' +
        'one that gives the whole host ({{ config.url }}, for a self-hosted tool; a URL setting gives its host) is ' +
        'shown to the user to confirm when a source is added. A switch between fixed hosts lists each of them.',
    ),
  baseUrl: text('API root (template), e.g. https://api.github.com.'),
  config: z
    .array(configFieldSchema)
    .default([])
    .describe(
      'Settings, entered per source. Put anything a user might want to change here, but have the user type only ' +
        "what the API can't list: credentials, what's needed to reach the API (a subdomain) and real preferences " +
        '(how far back to read). Anything the API lists, e.g. repositories or object types, takes options.',
    ),
  auth: authSchema.default({ type: 'none', extra: { headers: {}, params: {}, body: {} } }),
  account: accountSchema.optional(),
  headers: templates(
    "Headers sent with every request to baseUrl's origin (templates). Never a secret: auth sends a credential, " +
      'and its extra a second one.',
  ),
  rateLimit: rateLimitSchema
    .optional()
    .describe(
      'Spaces requests out, for every stream without its own rateLimit. Set it from the limit of the endpoints most ' +
        "streams use, not the strictest one. Keep it under the documented average, leaving room for the API's own " +
        'bursts and retries, e.g. 2.5 for an average of 3 per second, or 1 for 5,000 per hour. 429 and 5xx ' +
        'responses are retried with backoff either way.',
    ),
  responseRules: z
    .array(responseRuleSchema)
    .default([])
    .describe(
      'Response rules for every stream, e.g. a 403 with X-RateLimit-Remaining "0" retried at X-RateLimit-Reset, or a 401 that ' +
        'fails with what to do.',
    ),
  streams: z
    .array(streamSchema)
    .describe(
      'The endpoints to sync, one table each. May be empty when streamTemplates defines at least one template.',
    ),
  streamTemplates: z
    .array(streamTemplateSchema)
    .default([])
    .describe(
      'Stream templates instantiated at discover time from a hidden discovery stream or structured_list setting ' +
        '(HTTP transport only).',
    ),
}

function requireStreamsOrTemplates(
  ctx: z.core.ParsePayload<{ streams: unknown[]; streamTemplates: unknown[] }>,
) {
  if (ctx.value.streams.length > 0 || ctx.value.streamTemplates.length > 0) return
  ctx.issues.push({
    code: 'custom',
    path: ['streams'],
    message: 'Too small: expected at least one stream or streamTemplate',
    input: ctx.value.streams,
  })
}

const TRANSPORT_DESCRIPTION =
  'How the connector sends its requests: "http" calls an API; "browser" sends them from inside a page of a ' +
  'website, for data behind a sign-in or with no API, and needs browser (topic browser).'

const httpSpecSchema = z
  .object({
    transport: z.literal('http').optional().default('http').describe(TRANSPORT_DESCRIPTION),
    ...specFields,
    browser: z
      .never({
        error: 'browser is only for a connector with transport "browser"; set that, or remove browser',
      })
      .optional()
      .describe('Refused: an HTTP connector has no browser.'),
  })
  .check(requireStreamsOrTemplates)

const browserSpecSchema = z
  .object({
    transport: z.literal('browser').describe(TRANSPORT_DESCRIPTION),
    ...specFields,
    browser: browserSchema,
  })
  .check(requireStreamsOrTemplates)

export const connectorSpecSchema = z
  .discriminatedUnion('transport', [httpSpecSchema, browserSpecSchema])
  .meta({
    id: 'ConnectorSpec',
    description:
      'A declarative connector. Strings marked "template" may contain {{ }} expressions, such as {{ config.key }}, ' +
      "{{ secrets.key }} (only in auth) and, in a partitioned stream's path, params, headers and body, " +
      '{{ partition.name }}; ' +
      'the Expressions part of the reference (topic expressions) says what else they can compute.',
  })

export type ConnectorSpec = z.infer<typeof connectorSpecSchema>
export type ConnectorSpecInput = z.input<typeof connectorSpecSchema>
export type HttpConnectorSpecInput = z.input<typeof httpSpecSchema>
export type BrowserConnectorSpec = Extract<ConnectorSpec, { transport: 'browser' }>
export type BrowserSettings = BrowserConnectorSpec['browser']
export type SignedInCheck = NonNullable<BrowserSettings['signedIn']>
export type ConfigFieldSpec = ConnectorSpec['config'][number]
export type FieldOptionsSpec = NonNullable<ConfigFieldSpec['options']>
export type AccountSpec = NonNullable<ConnectorSpec['account']>
export type TokenExchangeAuth = Extract<ConnectorSpec['auth'], { type: 'token_exchange' }>
export type SignedJwtAuth = Extract<ConnectorSpec['auth'], { type: 'jwt' }>
export type PartitionSpec = NonNullable<StreamSpec['partition']>
export type ProductMember = Extract<PartitionSpec, { type: 'product' }>['of'][number]

export type Lookup = StreamSpec['lookups'][number]
export type Columnar = NonNullable<StreamSpec['columnar']>
export type PageExtractionSpec = NonNullable<StreamSpec['page']>

export type RecordsRead =
  | { kind: 'hook'; expression: string }
  | { kind: 'path'; path: string }
  | { kind: 'columnar'; path: string; columnar: Columnar }

export function recordsRead(stream: Pick<StreamSpec, 'records' | 'columnar'>): RecordsRead {
  if (stream.records.startsWith('{{')) return { kind: 'hook', expression: stream.records }
  if (stream.columnar) return { kind: 'columnar', path: stream.records, columnar: stream.columnar }
  return { kind: 'path', path: stream.records }
}
