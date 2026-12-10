import { z } from 'zod'
import { target, text } from './spec-primitives.ts'

const pathsSchema = z.union([z.string(), z.array(z.string()).min(1)])

export const columnarSchema = z
  .object({
    names: pathsSchema
      .optional()
      .describe(
        'Path in the response to the list of column names, e.g. columnHeaders[*].name; a list of paths joins their ' +
          'lists in order, e.g. ["dimensionHeaders[*].name", "metricHeaders[*].name"]. Left out, the first row of ' +
          "each page's rows names the columns and isn't a record, so a stream with pagination needs names.",
      ),
    cells: pathsSchema
      .default('')
      .describe(
        'Path from each row to its list of values; "" when the row is the list. A list of paths joins their lists ' +
          'in order, e.g. ["dimensionValues", "metricValues"].',
      ),
    value: z
      .string()
      .default('')
      .describe(
        'Path from each cell to its value, for APIs that wrap each one, e.g. value for { "value": "12" }.',
      ),
  })
  .meta({
    id: 'Columnar',
    description:
      'Reads a report API that sends column names once and each row as a list of values by position: records points ' +
      'at the rows, and each row becomes a record keyed by the column names. A row with more or fewer values than there ' +
      'are columns fails the stream. Use it instead of a records expression for that shape.',
  })

export const FILE_PAGE_LINES = 1000

export const MAX_FILE_LINE_MB = 16

export const MAX_ZIP_COMPRESSED_GB = 2

export const MAX_ZIP_UNCOMPRESSED_GB = 10

export const MAX_ZIP_ENTRIES = 10_000

const fileUrlField = text(
  'Template computing one http(s) file URL when the response or export names the file rather than being it, e.g. ' +
    '{{ response.download_uri }} or {{ export.downloadUrl }}. Reads response and headers (lowercase) when path is ' +
    'set, export and exportHeaders when export is set, plus config and partition, never secrets. Fetched with GET, ' +
    'host-checked (redirects included), paced and retried until response starts; auth and headers go only to ' +
    "baseUrl's origin, and query strings are redacted from traces, logs and errors. On pre-first-byte 401/403, " +
    're-runs path or export.poll once to refresh an expired URL. Fails if empty or not http(s) unless ' +
    'export.emptyOnMissingUrl is true. Omit when the response body is the file.',
).optional()

const fileUrlsField = text(
  'One {{ }} expression returning a list of http(s) file URLs to download in sequence, e.g. {{ response.files }} ' +
    'or {{ export.downloadUrls }}. Mutually exclusive with url. Reads response and headers (lowercase) when path is ' +
    'set, export and exportHeaders when export is set, plus config and partition, never secrets. Each URL is ' +
    'fetched with GET under the same host check, origin-scoped auth, query redaction and one-shot 401/403 refresh ' +
    'as url. An empty list succeeds with zero records; a non-array or non-http(s) entry fails the read.',
).optional()

const fileEntryField = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Glob pattern selecting members of a ZIP archive to read, e.g. "*.csv" or "reports/**/*.jsonl.gz". Directories ' +
      'and __MACOSX/ entries are always skipped, and path traversal entries are refused; omit to read every file ' +
      'entry. Ignored when the file is not a ZIP archive.',
  )

const jsonlFileSchema = z
  .strictObject({
    format: z.literal('jsonl'),
    url: fileUrlField,
    urls: fileUrlsField,
    entry: fileEntryField,
  })
  .describe(
    'JSON Lines, one JSON value per line, each one record; blank lines are skipped. ' +
      `A line that isn't JSON, or is longer than ${MAX_FILE_LINE_MB} MB, fails the read with its line number.`,
  )

const csvFileSchema = z
  .strictObject({
    format: z.literal('csv'),
    url: fileUrlField,
    urls: fileUrlsField,
    entry: fileEntryField,
    delimiter: z
      .string()
      .length(1)
      .refine((value) => !['\r', '\n', '"'].includes(value), 'cannot be a newline or quote')
      .default(',')
      .describe('Single-character field delimiter, e.g. ",", "\\t" (for TSV), ";" or "|".'),
    headers: z
      .union([z.literal(true), z.array(z.string().min(1)).min(1)])
      .default(true)
      .describe(
        'true to read column names from the first CSV row (after skipRows), or an explicit list of column names ' +
          'for headerless files or to replace localized headers (paired with skipHeader: true).',
      ),
    skipRows: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        'Number of raw lines to skip at the top of the file before the header or first data row, e.g. report banners.',
      ),
    skipHeader: z
      .boolean()
      .default(false)
      .describe(
        "When headers is an explicit list of column names, true skips the file's own header row (e.g. localized " +
          'headers) before reading data rows. Refused when headers is true.',
      ),
    nullValues: z
      .array(z.string())
      .default([])
      .describe('Cell values treated as null before mapping and coercion, e.g. ["", "--", "N/A"].'),
  })
  .describe(
    'RFC-4180 CSV or TSV, one row per record; a leading UTF-8 BOM and blank lines are skipped. ' +
      `A malformed row, ragged row, or row longer than ${MAX_FILE_LINE_MB} MB fails the read with its row number.`,
  )

const XML_RECORD_PATH = /^[^.\s]+(?:\.[^.\s]+)*$/

const JSON_ARRAY_SEGMENT = /^([^[\]]*)((?:\[(?:\*|\d+)\])*)$/

function isValidJsonArrayPath(path: string): boolean {
  if (path === '') return true
  return path.split('.').every((segment) => {
    const match = JSON_ARRAY_SEGMENT.exec(segment)
    return match !== null && (match[1] !== '' || match[2] !== '')
  })
}

const xmlFileSchema = z
  .strictObject({
    format: z.literal('xml'),
    url: fileUrlField,
    urls: fileUrlsField,
    entry: fileEntryField,
    recordPath: z
      .string()
      .refine(
        (value) => XML_RECORD_PATH.test(value),
        'must be a dot-separated element path, e.g. rss.channel.item',
      )
      .describe(
        'Dot-separated element path to each record element, e.g. "rss.channel.item" or ' +
          '"AmazonEnvelope.Message.OrderReport".',
      ),
    forceArrays: z
      .array(z.string().min(1))
      .default([])
      .describe(
        'Child element names always emitted as arrays even when only one child appears, e.g. ["Item", "Tag"].',
      ),
  })
  .describe(
    'Streaming XML parsed with DTDs and external entities disabled; each element matching recordPath becomes one ' +
      'record object (attributes as "@name", mixed text as "#text", child elements by tag name). ' +
      `Malformed XML, DTD/entity declarations, or a single record larger than ${MAX_FILE_LINE_MB} MB fails the read.`,
  )

const jsonArrayFileSchema = z
  .strictObject({
    format: z.literal('json_array'),
    url: fileUrlField,
    urls: fileUrlsField,
    entry: fileEntryField,
    recordsPath: z
      .string()
      .default('')
      .refine(
        isValidJsonArrayPath,
        'must be empty or a dot path with optional [*] or [index], e.g. results or [*].results[*]',
      )
      .describe(
        'Optional dot path to the array of records in the JSON document, e.g. "results", "data.items" or ' +
          '"[*].results[*]". Leave empty or omit when the document is a top-level JSON array.',
      ),
  })
  .describe(
    'Streaming JSON array (top-level or nested at recordsPath), emitting each element as one record without holding ' +
      `the whole document in memory. Invalid JSON or a single element larger than ${MAX_FILE_LINE_MB} MB fails the read.`,
  )

export const fileSchema = z
  .discriminatedUnion('format', [jsonlFileSchema, csvFileSchema, xmlFileSchema, jsonArrayFileSchema])
  .meta({
    id: 'StreamFile',
    description:
      "The stream's data is one or more files: its response body (or, with url or urls, the file or files named " +
      'by the response or export), streamed as it arrives so files of any size sync. ZIP archives (spooled to a ' +
      `size-capped temp file: ${MAX_ZIP_COMPRESSED_GB} GB compressed, ${MAX_ZIP_UNCOMPRESSED_GB} GB uncompressed, ` +
      `${MAX_ZIP_ENTRIES.toLocaleString('en')} entries) and gzip streams (including gzip inside ZIP entries) unpack ` +
      'automatically from their magic bytes; use entry to filter ZIP members. Records are handed on in pages of ' +
      `${FILE_PAGE_LINES.toLocaleString('en')} through filters, computed fields, lookups, the cursor and commits, ` +
      'and maxPages does not apply. A file has no records path and no pages to request, so records, columnar, ' +
      'single and pagination are left out; read nested fields with fields paths. Response rules with body patterns ' +
      'do not apply to 2xx file bodies. A download broken mid-body fails with the line, row or record count and is ' +
      'not resumed. Only with transport "http".',
  })

export const scriptFileSchema = z.discriminatedUnion('format', [
  jsonlFileSchema.omit({ url: true, urls: true }),
  csvFileSchema.omit({ url: true, urls: true }),
  xmlFileSchema.omit({ url: true, urls: true }),
  jsonArrayFileSchema.omit({ url: true, urls: true }),
])

export const lookupSchema = z
  .object({
    field: text(
      'Field the results are added to in each record. Declare it in schema with type "array" (and singular, e.g. ' +
        '"company"), so it lands in a child table such as deal_company.',
    ),
    path: text('Path appended to baseUrl (template), e.g. /crm/v4/associations/deal/company/batch/read.'),
    ids: text('Dot path to the id each record is looked up by, e.g. id.'),
    param: text(
      'Where the batch of ids goes: a query parameter, sent comma-separated with GET (e.g. ids), or with in "body" a ' +
        'body path holding an array, sent with POST (e.g. inputs).',
    ),
    in: target,
    item: z
      .string()
      .optional()
      .describe(
        'For a body: wraps each id as an object with this key, e.g. id for [{ "id": "1" }]; leave out for plain ids.',
      ),
    batchSize: z.number().int().positive().default(100).describe('Most ids per request.'),
    records: z
      .string()
      .default('')
      .describe('Dot path to the array of results in the response body; "" when the body is the array.'),
    match: text('Dot path in each result to the id of the record it belongs to, e.g. from.id.'),
    value: z
      .string()
      .optional()
      .describe(
        'Dot path in each result to what is added, e.g. to[*].toObjectId (a list is added item by item); leave out to add ' +
          'the whole result.',
      ),
  })
  .meta({
    id: 'Lookup',
    description:
      "After each page, looks the page's records up on a batch endpoint and adds the results to them, for APIs that " +
      'return related data separately, like HubSpot associations on search results. Each batch is a GET with the ids in ' +
      'the query, or with in "body" a POST with them in the body; it sends the stream\'s headers and follows its response ' +
      'rules, and its response is not paged. A record no result names gets an empty list; a record with no id at ids ' +
      "isn't looked up, and its field stays null. Results naming no record of the page are ignored. A response rule that " +
      'skips a lookup fails the read, since the records would otherwise land without it.',
  })

export const tombstoneSchema = z
  .object({
    params: z
      .record(z.string(), z.string())
      .refine((v) => Object.keys(v).length > 0, 'needs at least one parameter')
      .describe(
        'Query parameters (templates) that list the deleted records instead, e.g. { "archived": "true" }.',
      ),
  })
  .meta({
    id: 'Tombstones',
    description:
      'After the read of each partition (or of the stream), reads the same endpoint again with its params, body and ' +
      'these params added, for APIs that list deleted or archived records separately (HubSpot: archived=true), and marks ' +
      'each one _deleted. It pages like the stream and is read in full each sync, without the incremental cursor or ' +
      'lookups. Best effort: a response rule that skips it, on any page, keeps what it read before. A test reads one ' +
      'page of it first, so the test shows it even when it stops early. Needs a primaryKey.',
  })
