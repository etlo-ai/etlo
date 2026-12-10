import { EXPRESSION_FUNCTIONS } from './expression-functions.ts'
import { EXPRESSION_LIMITS, RECORDS_LIMITS, SMALLER_PAGES } from './expressions.ts'
import {
  COLUMNAR_EXAMPLE,
  EXAMPLE_SPEC,
  GRAPHQL_EXAMPLE_SPEC,
  PAGE_EXTRACTION_EXAMPLE_SPEC,
  RECORDS_EXAMPLES,
  SEARCH_EXAMPLE_STREAM,
} from './reference-examples.ts'
import { compactJson } from './reference-schema.ts'

export function columnarSection() {
  const { stream, response, gives } = COLUMNAR_EXAMPLE
  return (
    'Columnar records: for a report API that sends the column names once and each row as a list of values by ' +
    'position, set columnar rather than writing a records expression. records points at the rows. names gives ' +
    'the column names, or is left out when the first row holds them (e.g. us-census: ' +
    '[["NAME","state"],["Alabama","01"]] with columnar {} gives [{"NAME":"Alabama","state":"01"}]); a paged stream ' +
    "needs names, since a later page's first row is a record. cells reads each row's values when the row is " +
    'not itself the list, and value reads each cell when the API wraps it. With headers and wrapped values listed ' +
    `apart (e.g. google-analytics-data-api), records "${stream.records}" with columnar ` +
    `${JSON.stringify(stream.columnar)} reads ${JSON.stringify(response)} as ${JSON.stringify(gives)}. A row ` +
    'with more or fewer values than there are columns fails the stream.'
  )
}

export function recordsSection() {
  const limits = RECORDS_LIMITS
  const examples = Object.values(RECORDS_EXAMPLES).map(
    (example) =>
      `- ${example.title}: "${example.records}" reads ${JSON.stringify(example.response)} as ` +
      `${JSON.stringify(example.gives)}.`,
  )
  return [
    "Records expressions: a stream's records may be one {{ }} expression instead of a path, for a response no " +
      'records path can read: records nested inside each item, parallel lists to zip into records, values by ' +
      "position that columnar can't read. A records path reads plain values too (a list of ids or names): a " +
      'field of "" or a computed column\'s record is the plain item. Prefer, in order: ' +
      'a records path; a mechanism of the format (columnar, fields, computed, partitions); a records expression ' +
      'only when neither fits. It runs once per page and reads response (the decoded body), headers (by lowercase name), ' +
      "partition, window (in an incremental stream) and config, but not secrets. It gives the page's records: a " +
      'list of objects, one record each; a single object, one record; null or nothing, no records. Any other item ' +
      '(a number, text, a nested list) fails the stream, so wrap plain values and flatten nested lists inside it. ' +
      'Its records then go through filter, lookups, computed, fields and the incremental cursor as if a path had ' +
      "read them, and a pagination's lastRecord is its last record. Inside a path such as response.items.{ }, a " +
      'name reads the item and $$ reads the input, as $$.partition.name does. Its limits are sized for a page: it ' +
      `fails the stream, naming its path, past ${limits.steps.toLocaleString('en')} steps, ` +
      `${limits.timeMs.toLocaleString('en')} ms, ${limits.depth} levels of nesting, a list of ` +
      `${limits.items.toLocaleString('en')} items or text of ${limits.text.toLocaleString('en')} characters it ` +
      `builds, or when it returns more than ${limits.records.toLocaleString('en')} records or ` +
      `${limits.size.toLocaleString('en')} characters of JSON for one page; ${SMALLER_PAGES} then.`,
    ...examples,
  ].join('\n')
}

export function browserSection() {
  return (
    'In-page requests: with transport "browser", a session first opens browser.startPage in the browser of the ' +
    "desktop app, then sends each stream's request with fetch from inside that page. The request is written as " +
    "for HTTP (path, params, method, body, pagination, incremental), so the site's own JSON requests, as its " +
    'pages make them, are the ones to replay; cookies and the headers its scripts add go with them. Leave auth ' +
    'at none: the page carries the session. Requests are paced by browser.delayMs. Such a connector syncs only ' +
    'while the desktop app runs. A site behind a login needs browser.signedIn (topic sign_in).\n\n' +
    "Network rules: the browser loads only the connector's hosts. Images, styles, fonts and media from other " +
    'hosts never load; scripts load from browser.scriptHosts once the user confirmed them. A sync sends GETs, and ' +
    "while a stream reads, a POST only to a path in that stream's posts the user approved for it: a stream with " +
    "method POST needs its own path there, and you can't approve one.\n\n" +
    'Needs repair: a site changes without notice, so a sync fails rather than store what a changed page gives. ' +
    'It fails as needs repair, naming the stream, when a stream that had rows on its last successful sync reads ' +
    "none, when a record lacks its primaryKey or a column in the stream's required, and when a request's " +
    'response no longer has a path the mapping read in it when test_connector last ran (each test records ' +
    "that shape, so test again after every change). Mark as required the columns a dashboard can't do without. " +
    'The source then offers Fix with agent, which opens a chat with the failure; a repair starts only from there.'
  )
}

export function signInSection() {
  return (
    'Sign-in: for a site behind a login, set browser.signedIn; the user signs in to the site themselves in the ' +
    'app, and only the session is kept. Pick a check that fails fast: the start page with the loginPath a ' +
    'signed-out visitor is sent to; a page with a selector only a signed-in visitor sees (a sign-out link), ' +
    "for a site that doesn't redirect; or a cheap request the site answers with 401 or 403 when signed out. Each " +
    'sync runs the check first, and stops with "sign in again" when it fails, and when a request is answered with ' +
    '401, 403 or an HTML page (a sign-in, CAPTCHA or block page) where data was expected; the source then shows ' +
    'a Sign in button. A source takes over the session its connector was tested in when it is added.'
  )
}

export function pageExtractionSection() {
  return (
    'Prefer a request: a stream built on the JSON request a page makes (topic browser) keeps working when the ' +
    "site's layout changes, and can be incremental. Read the page only when the data is in no request. Pick " +
    'selectors by class, id or data- attribute rather than position (tr:nth-child(2)), which the next redesign ' +
    'breaks. A detail page per record is a stream partitioned by the list, its path reading the partition value.\n\n' +
    'Example (a list read from the page by its next link, a computed column cleaning a money text into a number, ' +
    `and each order's own page read once per row):\n${compactJson(PAGE_EXTRACTION_EXAMPLE_SPEC)}`
  )
}

export function expressionsSection() {
  const limits = EXPRESSION_LIMITS
  const functions = EXPRESSION_FUNCTIONS.map((fn) => `- ${fn.usage}: ${fn.description}`)
  return [
    'Expressions: each {{ }} in a template is one JSONata expression (docs.jsonata.org). It reads config.key, ' +
      "in auth secrets.key, and in a partitioned stream's path, params, headers and body partition.name; a list " +
      'setting reads as a list. In a stream with schemaFrom, path, params, headers and body also read discovered.fields ' +
      '(each { source, column, type }); in a stream template, expressions also read item (the discovery record or ' +
      'structured_list entry). Only auth reads secrets, so a secret is sent only as auth sends it: a template ' +
      'anywhere else that reads secrets.key, or the whole input with a bare $ or $$, is refused, and runs with ' +
      'no secrets. Text around it is kept, as in "token {{ secrets.token }}". In a JSON body, a string that is ' +
      "one expression keeps its value's type (a number, a list). A pagination's token or url also reads response, " +
      'headers and lastRecord. In params, firstPage is true on the first page of a read (and of a keyset restart), ' +
      'and a param whose expression gives no value is left out, so {{ firstPage ? 100 }} goes with the first page ' +
      "only and {{ config.team }} only when that setting is set. A stream's computed fields and filter read record " +
      '(the record being read) and, in an incremental stream, window.start and window.end. Common forms: a & b ' +
      'joins text; c ? a : b; ' +
      'a ?: b falls back when a is empty or missing, a ?? b only when it is missing; $string, $number, $substring, ' +
      '$split, $join, $replace, $lowercase, $uppercase, $trim, $map, $encodeUrlComponent, $base64encode; $millis() ' +
      "and $now() give the time of the request; $each(object, function($v, $k) { … }) maps an object's fields, " +
      '$lookup(object, name) reads one by name, and a in [b, c] tests membership. An integer past 2^53 (a snowflake ' +
      "id) reads as its digits: <, <=, > and >= order it against a number or other digits by its value, and = matches it with text, as in record.id = '1311706813464461312'. A path or $each that yields one " +
      'item gives that item, not a list of one, so wrap it in [ ] where a list is needed, such as a column that ' +
      'lands in a child table. An expression has no I/O, and it fails the read, naming its path, ' +
      `past ${limits.steps.toLocaleString('en')} steps, ${limits.timeMs.toLocaleString('en')} ms, ${limits.depth} levels of nesting, a ` +
      `list of ${limits.items.toLocaleString('en')} items or text of ${limits.text.toLocaleString('en')} ` +
      'characters it builds.',
    "Functions beyond JSONata's own:",
    ...functions,
  ].join('\n')
}

export function exampleSections() {
  return [
    `Example (the account from /user; repositories picked from the ones the token can access, All by default; ` +
      `issues per repository, comments per issue; rows of issue_comments are keyed by repository, ` +
      `issue_number and id; issues filter with since, oldest first, while pull_requests, which GitHub can sort but not ` +
      `filter by update, read newest first and stop at the cursor):\n${compactJson(EXAMPLE_SPEC)}`,
    `GraphQL example (POST body; the page cursor and the incremental filter go into variables, created when missing):\n${compactJson(GRAPHQL_EXAMPLE_SPEC)}`,
    `Search endpoint example, one stream of a HubSpot spec (POST body; cursor at paging.next.after sent back as after; the ` +
      `incremental cursor replaces the filter's starting value, in epoch milliseconds; HubSpot search returns at most 10,000 ` +
      `results per query):\n${compactJson(SEARCH_EXAMPLE_STREAM)}`,
  ]
}
