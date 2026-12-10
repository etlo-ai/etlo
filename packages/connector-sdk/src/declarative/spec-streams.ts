import { z } from 'zod'
import { streamJsonSchema } from '../json-schema.ts'
import { DEFAULT_SCHEMA_DRIFT, EXTRA_COLUMN, SCHEMA_DRIFT_RULES } from './schema-drift.ts'
import { browserPostSchema, pageExtractionSchema } from './spec-browser.ts'
import { exportSchema } from './spec-export.ts'
import { incrementalSchema, keysetSchema, paginationSchema } from './spec-pagination.ts'
import { DEFAULT_MAX_PARTITIONS, PARTITION_LIMIT, partitionSchema } from './spec-partitions.ts'
import { id, rateLimitSchema, responseRuleSchema, templates, text } from './spec-primitives.ts'
import { columnarSchema, fileSchema, lookupSchema, tombstoneSchema } from './spec-records.ts'
import { schemaFromSchema } from './spec-schema-from.ts'

export const sharedStreamFields = {
  params: templates(
    'Query parameters (templates), e.g. { "state": "all", "per_page": "100" }. One whose expression gives no value ' +
      'is left out; firstPage tells the first page from later ones, e.g. { "sort": "{{ firstPage ? \'asc\' }}" }. ' +
      'Never a secret: auth sends a credential, and its extra a second one.',
  ),
  headers: templates(
    'Extra request headers for this stream (templates). Never a secret: auth sends a credential, and its extra a second one.',
  ),
  responseRules: z
    .array(responseRuleSchema)
    .default([])
    .describe(
      "This stream's response rules, checked before the connector's, e.g. a 409 skip for an empty repository.",
    ),
  method: z
    .enum(['GET', 'POST'])
    .default('GET')
    .describe(
      "HTTP method. POST is for APIs that take their query in a JSON body: GraphQL, and search endpoints such as HubSpot's. " +
        "Never for a request that creates, joins or changes anything: a stream only reads the user's account. " +
        'A stream with a script has no method: its script sends GET, and POST to a path its posts lists. ' +
        'A POST response with a non-empty top-level "errors" array (how GraphQL reports a bad query) fails the sync.',
    ),
  body: z
    .record(z.string(), z.unknown())
    .optional()
    .describe(
      'JSON request body, for POST; sent as application/json. String values anywhere in it are templates. A string that is ' +
        "one expression keeps its value's type, so a number setting or partition value stays a number. For GraphQL: " +
        '{ "query": "query($after: String) { … }", "variables": {} }, with pagination and incremental writing into variables. ' +
        'Never a secret: auth sends a credential, and its extra a second one.',
    ),
  records: z
    .string()
    .default('')
    .describe(
      'Dot path to the array of records in the response body, e.g. results for { "results": [...] }, which most list ' +
        'endpoints send; "" only when the body itself is the array. [*] reads every element ' +
        'and later [*] flatten into one list: list[*].contact when each record is wrapped, groups[*].items[*] when ' +
        'records come grouped. A value starting with {{ is a records expression instead, for a response no path ' +
        'can read: it gives the page\'s records (see "Records expressions", topic record_mapping). Prefer a path, then a mechanism ' +
        '(columnar for rows of values by position), and an expression only when neither fits.',
    ),
  columnar: columnarSchema.optional(),
  export: exportSchema.optional(),
  file: fileSchema.optional(),
  single: z
    .boolean()
    .optional()
    .describe(
      'The response is one record rather than a list: the records path points at an object, e.g. ' +
        '/repos/{{ config.repo }}, or a detail endpoint read once per partition. Takes no pagination.',
    ),
  primaryKey: z
    .array(z.string())
    .default([])
    .describe(
      'Columns that identify a record. Incremental streams need one. With one, a full-refresh stream marks records a ' +
        'complete read no longer returns as _deleted, and arrays become child tables; streams without a stable id leave it ' +
        'empty, and their table is replaced on each read.',
    ),
  schema: streamJsonSchema,
  schemaFrom: schemaFromSchema.optional(),
  fields: z
    .record(z.string(), z.union([z.string(), z.array(z.string()).min(1)]))
    .default({})
    .describe(
      "Column → path in each record, when it isn't the column name: a.b, a[0].b, or a[*].b for a list, " +
        'e.g. { "author": "user.login", "labels": "labels[*].name" }. "" reads the record itself, so when records ' +
        'points at plain values (a list of ids), { "id": "" } stores each one as a column. A list of paths takes the first one that is set ' +
        '(not missing, null or ""), e.g. { "updatedAt": ["updatedAt", "createdAt"] } for records that have no ' +
        'updatedAt until they are first edited. Each source path keeps its own column when the schema declares one (createdAt above stays ' +
        'as sent); give the coalesced value a column of its own to keep the raw updatedAt too. An incremental ' +
        'cursorField reads the column, so it sees the coalesced value.',
    ),
  computed: z
    .record(z.string(), z.string())
    .default({})
    .describe(
      'Column → template computed for each record, for a value no path reads as it is: ' +
        '{ "full_name": "{{ record.first & \' \' & record.last }}", "day": "{{ $substring(record.created_at, 0, 10) }}" }. ' +
        'It reads record (the record as the API sent it, with lookups added; the value itself when records ' +
        'points at plain values), partition.name and config (never secrets: the column lands in a table), ' +
        'and in an incremental stream window.start and window.end: the bounds of the read the record came from, ' +
        'as ISO 8601 date-times (window.start is missing on a first sync that has no start). A template that is ' +
        "one expression keeps its value's type; one that gives no value stores null, as a missing field does. The " +
        'column must be in schema.properties and not in fields; an incremental cursorField may be one, and one declared ' +
        'as an array of items lands in a child table like a field would, e.g. an object of named properties turned ' +
        'into rows.',
    ),
  filter: z
    .string()
    .optional()
    .describe(
      'Keeps only the records this expression is true for, e.g. "{{ record.type = \'invoice\' }}" or ' +
        '"{{ $not(record.archived) }}"; one {{ }} expression, reading what computed reads, except lookups: it runs ' +
        'before them, so a dropped record costs no lookup. Missing, null, false, 0, "" and empty lists drop the ' +
        'record. A dropped record is as if the API never sent it: it lands in no table, gives a child stream no ' +
        'partition and moves no cursor.',
    ),
  pagination: paginationSchema.default({ type: 'none' }),
  keyset: keysetSchema.optional(),
  incremental: incrementalSchema.optional(),
  fullRefreshReason: z
    .string()
    .min(1)
    .optional()
    .describe(
      'For a stream without incremental: why every sync reads it in full, e.g. "The statuses endpoint takes no ' +
        'updated-since filter." The community asks for incremental wherever the API can filter by change, and this ' +
        'reason otherwise.',
    ),
  schemaDrift: z
    .enum(SCHEMA_DRIFT_RULES)
    .optional()
    .describe(
      "What a sync does with a record that doesn't fit the schema: a top-level field no part of the stream reads (a " +
        "column, fields, computed, filter, lookups, a partition value, a child's partition, keyset or the page token), " +
        `or a value its column's type can't hold. keep: the record's ${EXTRA_COLUMN} column (JSON) holds them, by field or column name, so nothing the API ` +
        'sent is lost; a drifted column is null. drop: unknown fields are left out and a drifted column is null. ' +
        "fail: the stream fails at the first such record, naming what didn't fit; what earlier pages committed stays. " +
        'evolve: unknown top-level fields become typed columns on their first non-null value (objects and arrays as JSON), ' +
        'widening safely in place on evolved columns only, capped at 500 with overflow in _extra. ' +
        `Each run's trace lists the unknown fields and drifted columns it met, whichever rule is set. Default ` +
        `${DEFAULT_SCHEMA_DRIFT}; community connectors state it.`,
    ),
  partition: partitionSchema.optional(),
  lookups: z
    .array(lookupSchema)
    .default([])
    .describe('Batch lookups that add related data to each page of records.'),
  tombstones: tombstoneSchema.optional(),
  maxPages: z
    .number()
    .int()
    .positive()
    .optional()
    .describe(
      'Safety stop for runaway pagination, per partition; reaching it fails the sync. Default 10,000. A next-page ' +
        'token or URL the API already gave, or a page with the records of the one before, fails the sync sooner.',
    ),
  maxPartitions: z
    .number()
    .int()
    .positive()
    .max(PARTITION_LIMIT)
    .optional()
    .describe(
      `Safety stop for fan-out: more partitions than this fail the sync. Default ${DEFAULT_MAX_PARTITIONS.toLocaleString('en')}, at most ${PARTITION_LIMIT.toLocaleString('en')}.`,
    ),
  rateLimit: rateLimitSchema
    .optional()
    .describe(
      "This stream's pace, replacing the connector's for its requests (lookups and tombstones included), for an " +
        'endpoint with a stricter limit than the rest, e.g. a search endpoint at 30 per minute: 0.5.',
    ),
}

export const streamSchema = z
  .object({
    name: id(
      'Stream and table name, unique in the spec. Singular, as every synced table is: issue, deal, pull_request. ' +
        'Arrays of items land in child tables named after it (issue_label).',
    ),
    path: text(
      'Path appended to baseUrl (template), e.g. /repos/{{ config.repo }}/issues. Required unless the stream has ' +
        'a script, or a two-step export job with file.url / file.urls.',
    ).optional(),
    script: z
      .string()
      .optional()
      .describe(
        "The stream script's file name, beside connector.json, e.g. invoice_line.js: a bare name ending in .js. " +
          'The script decides the requests and their order (topic stream_scripts), so the stream has no path, method, ' +
          'params, headers, body, pagination, file, export or tombstones; everything else it declares works as for ' +
          'any stream. Its one default export is an async generator function, handed request, file, wait and log, ' +
          'that yields pages; it may not name fetch, import, require, process or Bun. That check keeps a script on ' +
          'its interface; it is not a security boundary. Only with transport "http", and a connector with one is ' +
          'never published.',
      ),
    ...sharedStreamFields,
    page: pageExtractionSchema.optional(),
    required: z
      .array(z.string())
      .optional()
      .describe(
        'Only with transport "browser": columns besides the primaryKey that every record has, e.g. ["total"]. A ' +
          'record without one (missing or null), like one without its primaryKey, fails the sync as needs repair: ' +
          'the site changed, and its table keeps what it had rather than storing empty columns. Name the columns a ' +
          "dashboard can't do without, not every column.",
      ),
    posts: z
      .array(browserPostSchema)
      .optional()
      .describe(
        'Only with transport "browser", or on a stream with a script: the POSTs this stream may send while it ' +
          'reads, each one a read, e.g. a search or a GraphQL query the page makes, or the request that starts a ' +
          "bespoke export its script polls. A sync sends GETs only, plus these: a browser stream's once the user " +
          "approved them for it; with method POST, the stream needs its own path here. A declarative HTTP stream's " +
          'own POST (including export.create and export.poll) needs no listing.',
      ),
    hidden: z
      .boolean()
      .optional()
      .describe(
        "Only read as another stream's parent (or union source), as a field's options or as the account, or as a " +
          'schemaFrom metadata or streamTemplates discovery stream; never synced into a table of its own. ' +
          'It is read in full, so it takes no incremental.',
      ),
  })
  .meta({
    id: 'Stream',
    description:
      'One endpoint, synced into one table plus a child table per array of items. Columns are snake_case and nested ' +
      'objects are flattened (see RecordSchema).',
  })

export type StreamSpec = z.infer<typeof streamSchema>

export const schemaDriftOf = (stream: StreamSpec) => stream.schemaDrift ?? DEFAULT_SCHEMA_DRIFT
