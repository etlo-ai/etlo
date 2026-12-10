import { EXPORT_EXAMPLE_SPEC, FILE_EXAMPLE_SPEC, STREAM_SCRIPT_EXAMPLE } from './reference-examples.ts'
import { compactJson } from './reference-schema.ts'
import { SCRIPT_CALLS_BETWEEN_PAGES } from './stream-script-read.ts'

export function fileStreamsSection() {
  return [
    'A stream is a file stream when the API answers with a file body, or with a link (url) or list of links (urls) ' +
      'to files (bulk downloads, finished exports, syndication feeds). Give it file, not pagination: bytes stream as ' +
      'they arrive in 1,000-record pages through filters, computed fields, lookups, cursors and commits without ' +
      'holding the whole file in memory. Supported formats:',
    '- jsonl: JSON Lines, one JSON value per line; blank lines skipped; 16 MB line cap.',
    '- csv: RFC-4180 CSV or TSV (delimiter "\\t", ";", "|", default ","). Strips a leading UTF-8 BOM, skips ' +
      'skipRows banner lines before the header, uses headers: true (first row) or an explicit column list (with ' +
      'skipHeader: true to replace localized headers), maps nullValues to null, and caps rows at 16 MB.',
    '- xml: streaming SAX extraction at recordPath (dot-separated tags, e.g. "rss.channel.item"), emitting attributes ' +
      'as "@name", mixed text as "#text", and child elements named in forceArrays always as arrays. DTDs and external ' +
      'entities are disabled (blocking XXE); 16 MB record cap.',
    '- json_array: streaming JSON array parser for top-level arrays (recordsPath "" or omitted) or nested arrays ' +
      '(e.g. "results" or "[*].results[*]"); 16 MB element cap.',
    'Containers and multi-file URLs: ZIP archives (spooled to a temp file capped at 2 GB compressed, 10 GB total ' +
      'uncompressed, 10,000 entries, deleted in finally) and gzip streams—including gzipped files inside ZIP ' +
      'entries—detect and unpack automatically from magic bytes. Directories and __MACOSX/ entries are skipped, path ' +
      'traversal entries are refused, and entry filters ZIP members by glob (e.g. "*.csv" or "reports/**/*.jsonl.gz"). ' +
      'Without url or urls the response body is the file; url names one file; urls is one {{ }} expression yielding ' +
      'a list of http(s) URLs streamed in order (an empty list succeeds with zero records). Every file host goes in ' +
      "hosts (redirects checked); only baseUrl's origin gets auth and headers, query strings are redacted from traces, " +
      'logs and errors, and a pre-first-byte 401/403 refreshes the URL-resolution step once.',
    'For an asynchronous create → poll → download job, combine export with file (topic export_jobs). For bespoke ' +
      'flows declarative streams cannot express (such as a paged list of file URLs or duplicate-job recovery), a ' +
      'project stream script streams files through its file() helper (topic stream_scripts).',
    'Example (a JSONL bulk link and a sharded TSV-in-ZIP urls download on another host, which never receives auth):\n' +
      compactJson(FILE_EXAMPLE_SPEC),
  ].join('\n\n')
}

export function exportJobsSection() {
  return [
    'Declarative export jobs: add export to an HTTP stream when an API requires creating an async report/export job, ' +
      'polling until ready, and then downloading files or paging JSON results. Export jobs are pure data and ' +
      'community-publishable (mutually exclusive with script; HTTP transport only).',
    'Lifecycle (runs once per partition and window before the read phase):\n' +
      '- create (default POST): starts the job. Templates read config, partition, window, cursor and discovered ' +
      '(never secrets). Ephemeral export POSTs need no posts listing. If the create response already matches done or ' +
      'empty, polling is skipped.\n' +
      '- poll (default GET): polls until status matches done, empty or failed. Templates read job (create response ' +
      'body), jobHeaders (lowercase), config, partition, window and discovered (never secrets).\n' +
      '- Status handling: status is a dot path or {{ }} expression (reading response, headers, window, config, ' +
      'partition). done is a value or list of values ready to read; empty finishes that partition/window with zero ' +
      'records (emptyOnMissingUrl: true also treats a done job with a null/missing file.url as empty); failed aborts ' +
      'immediately and extracts a redacted reason from error.\n' +
      '- Waiting, resume and refresh: polling backs off from interval (default PT2S) to maxInterval (default PT30S), ' +
      'honours HTTP Retry-After, reports wait deadlines so the stall watchdog never mistakes polling for a stall, and ' +
      'fails past timeout (default PT30M, max PT2H) naming the last status. Setting jobId checkpoints the in-flight ' +
      'job (without advancing the cursor) so an interrupted sync resumes polling within ttl (default PT6H) instead of ' +
      'creating a duplicate job. On a pre-first-byte 401/403 fetching a file URL, Etlo re-runs poll (two-step) or ' +
      'path (three-step) once to refresh an expired pre-signed URL.',
    'Composition: once done, the completed job response body is in scope as export and lowercase headers as ' +
      'exportHeaders:\n' +
      '- Two-step file export: omit path and set file.url or file.urls reading {{ export... }}.\n' +
      '- Three-step file export: set path reading {{ export... }} (e.g. document metadata) plus file.url/urls reading ' +
      '{{ response... }}.\n' +
      '- Export-then-paginate JSON: set path reading {{ export... }} plus pagination and records.',
    'Example (two-step multi-file CSV-in-ZIP export, three-step XML document export, and export-then-paginate JSON):\n' +
      compactJson(EXPORT_EXAMPLE_SPEC),
  ].join('\n\n')
}

export function streamScriptsSection() {
  const used =
    "A stream script is one JavaScript file for one stream, beside connector.json, that decides the stream's " +
    'requests and their order; the stream keeps its name, key, cursor and columns in the spec. ' +
    'Prefer declarative mechanisms first: use file (topic file_streams) for bulk files and archives, and export ' +
    '(topic export_jobs) for standard create → poll → download/paginate export jobs. Write a script only for request ' +
    'logic the format has no mechanism for: bespoke export choreography (such as HTTP 425 duplicate-job lookup or ' +
    'inspecting a gzipped error document), a paged list of file URLs, a list to recurse into to any depth, a request ' +
    'per record for a detail or cut-off list, a probe for which endpoint the account has, a long parameter split over ' +
    'several requests, nested GraphQL paging, or halving a window whose request fails. ' +
    'A script is for requests only, so these stay in the spec: auth, including signing and chained tokens ' +
    '(a script is handed no secret; topic auth); another host (request and file reach hosts only, and off-origin ' +
    'requests receive no auth); file parsing (use file() instead of buffering downloads via request()); streams or ' +
    'columns decided at run time; and what happens to rows after a page. When neither a mechanism nor a script reads ' +
    'a stream, tell the user plainly which stream and why, leave that stream out and build the rest.'
  const handed = [
    'The file is one module, written as export default async function* read({ request, file, wait, log, config, ' +
      'partition, window, cursor }) { … } (a constant holding the function is refused), in plain JavaScript ' +
      'with no imports or packages; naming fetch, import, require, process or Bun is refused. Etlo calls it once ' +
      'per read it plans (one partition, and one window within it) and it keeps nothing between calls. It yields ' +
      "pages, each any JSON value (or parsed record arrays from file()), and the stream's records path or hook, " +
      "filters, fields, lookups, the cursor and checkpoints work on them as on fetched pages. The stream's maxPages " +
      `counts yielded pages; a script that makes ${SCRIPT_CALLS_BETWEEN_PAGES.toLocaleString('en')} requests, file() ` +
      'calls and waits without yielding a page is stopped as looping. Its argument:',
    '- request: request(method, path, { params, headers, body }) answers { status, headers, body }, headers by ' +
      'lower-case name and body decoded JSON. path starts with / and is joined to baseUrl, or is a full URL the ' +
      'API returned (a next-page link); either reaches hosts only. GET is always sent; POST sends body, a JSON ' +
      "object, and only to a path on baseUrl that the stream's posts lists with what it reads; PUT, PATCH and " +
      'DELETE are refused. Etlo adds auth, paces, retries and applies response rules; a header the script sets ' +
      "never replaces auth. Auth and the spec's headers go only to baseUrl's origin (scheme, host and port): a " +
      'full URL on another origin is sent with no auth and only the headers the script sets, besides accept and, ' +
      'with a body, content-type. A request that still fails throws an error with message, status and body (the ' +
      'response text, masked), which the script may catch to halve a window, look up a duplicate job or try another ' +
      'endpoint; a skip rule throws one without a body. Uncaught, it ends the read as it would a declarative one.',
    "- file: file(urlOrPath, options) is an async generator yielding 1,000-record pages directly from Etlo's " +
      'streaming file reader without holding raw bytes in script memory. Use yield* file(url, options) to pass ' +
      'pages straight into the stream pipeline (with records omitted), or for await (const page of file(url, options)) ' +
      'to inspect, enrich or read multiple files (such as a gzipped error document). urlOrPath is a path starting ' +
      'with / on baseUrl or a full http(s) URL (host-checked including redirects, throttled, retried up to first ' +
      "byte, auth and spec headers sent only on baseUrl's origin, query strings redacted from traces, logs and " +
      'errors). options takes format ("jsonl", "csv", "xml", "json_array") plus that format\'s declarative options ' +
      '(delimiter, headers, skipRows, skipHeader, nullValues, recordPath, forceArrays, recordsPath, entry) and ' +
      'optional requestHeaders (HTTP headers, never overriding auth). ZIP and gzip layers unpack automatically ' +
      'with all archive and record caps enforced; breaking out, aborting or hitting test page budgets cancels the ' +
      'download and deletes any spooled temp ZIP immediately, and file() counts toward the loop guard.',
    '- wait: wait(ms), at most 15 minutes a call, shown as a wait and never as a stall.',
    "- log: log(message) writes a masked line to the run's log.",
    '- config: the settings as request templates read them, with no secrets.',
    "- partition: the partition's values by name; {} without partitions.",
    "- window: the read's bounds { start, end } as ISO date-times when incremental has step (start missing on " +
      'a first sync without one); otherwise null.',
    '- cursor: the saved cursor value; null on the first sync.',
    '- discovered: when the stream declares schemaFrom, { fields: [{ source, column, type }] } discovered before ' +
      'the read (e.g. to chunk a long property list over several requests).',
    'A stream with a script has no path, method, params, headers, body, pagination, file, export, tombstones, ' +
      'incremental.param or incremental.endParam; everything else it declares works as for any stream. A ' +
      'connector with a script stays in the project and is never published.',
  ]
  const example =
    'Example (a bespoke export flow that recovers from HTTP 425 duplicate-job errors and streams the CSV download ' +
    `with yield* file()), connector.json:\n${compactJson(STREAM_SCRIPT_EXAMPLE.spec)}\nreport_row.js:\n` +
    STREAM_SCRIPT_EXAMPLE.script
  return [used, handed.join('\n'), example].join('\n\n')
}
