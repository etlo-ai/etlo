import { z } from 'zod'
import { positiveDuration, target, text } from './spec-primitives.ts'

const hasMorePath = text(
  'Dot path to a boolean that is false on the last page, e.g. data.issues.pageInfo.hasNextPage; saves a request for an empty page.',
).optional()

export const paginationSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('none') }).describe('One request returns everything.'),
    z
      .object({
        type: z.literal('page'),
        param: text('Page number parameter, e.g. page.'),
        start: z.number().int().default(1).describe('Number of the first page.'),
        sizeParam: text('Page size parameter, e.g. per_page.').optional(),
        size: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Page size to request; a shorter page ends the stream.'),
        in: target,
        hasMorePath,
      })
      .describe('?page=1,2,3… until a page comes back short (when size is set) or empty.'),
    z
      .object({
        type: z.literal('offset'),
        param: text('Offset parameter, e.g. offset.'),
        limitParam: text('Page size parameter, e.g. limit.'),
        limit: z.number().int().positive().describe('Page size to request; a shorter page ends the stream.'),
        in: target,
        hasMorePath,
      })
      .describe('?offset=0,100,200… until a page comes back short.'),
    z
      .object({
        type: z.literal('cursor'),
        path: text(
          'Dot path to the next-page token in the response body, e.g. meta.next_cursor or data.issues.pageInfo.endCursor. ' +
            'Give path or token.',
        ).optional(),
        token: text(
          "Template computing the next-page token, for a token path can't reach: it reads response (the body), headers " +
            "(by lowercase name) and lastRecord (the page's last raw record) besides config and partition, " +
            'e.g. {{ lastRecord.id }} or {{ response.startAt + response.maxResults }}. Give path or token.',
        ).optional(),
        param: text(
          'Parameter that sends the token back, e.g. cursor; with in "body" a body path, e.g. variables.after for GraphQL.',
        ),
        in: target,
        hasMorePath,
      })
      .describe(
        'A next-page token from the response, sent back with the next request; stops when it is empty or a page is empty.',
      ),
    z
      .object({
        type: z.literal('next_url'),
        path: text(
          "Dot path to the next page's URL (absolute or relative) in the response body. Give path or url.",
        ).optional(),
        url: text(
          "Template computing the next page's URL (absolute or relative), reading what a cursor's token does, e.g. " +
            '{{ response.links.next ?: response.next_page_uri }}. Give path or url.',
        ).optional(),
      })
      .describe(
        "The response holds the next page's URL; stops when it is empty. A POST stream sends its body again. A URL " +
          "on another origin than baseUrl's gets no auth and none of the spec's headers.",
      ),
    z
      .object({ type: z.literal('link_header') })
      .describe(
        'RFC 8288 Link header with rel="next", as GitHub sends. A link on another origin than baseUrl\'s gets no ' +
          "auth and none of the spec's headers.",
      ),
  ])
  .meta({ id: 'Pagination', description: 'How a stream gets from one page to the next.' })

export const incrementalSchema = z
  .object({
    cursorField: text(
      "Column holding the record's last-modified time: a date-time string or an integer (Unix time) column.",
    ),
    param: text(
      'Query parameter that filters to records changed since the cursor, e.g. since or updated_after; with in "body" a body ' +
        'path, e.g. variables.filter.updatedAt.gt (Linear) or filterGroups[0].filters[0].value (HubSpot search). Leave it out ' +
        'when the API has no such filter: every sync then reads the records and drops those older than the cursor itself, ' +
        'reading every page unless order is "desc".',
    ).optional(),
    in: target,
    format: z
      .enum(['iso', 'date', 'unix', 'unix_ms'])
      .default('iso')
      .describe(
        'How param sends the cursor: iso (2026-01-02T03:04:05.000Z), date (2026-01-02), unix (seconds) or unix_ms. In a body, ' +
          'unix and unix_ms are numbers.',
      ),
    lookbackSeconds: z
      .number()
      .int()
      .min(0)
      .default(0)
      .describe(
        "Re-read this much before the cursor, for APIs whose updates show up late or whose order isn't exact: param sends the " +
          'cursor minus this, and records are dropped (and a "desc" read stops) only when older than the cursor minus this. ' +
          'With order "desc" it is also how far out of order the API may return records while the read still stops early; ' +
          'sorted lists are often off by minutes to an hour, so 3600 is a safe start.',
      ),
    endParam: text(
      'Parameter (or body path, with in "body") that sends the read\'s upper bound, in the same format as param: the end of ' +
        'each window with step, else the time the read started. For APIs that filter on a range, such as HubSpot search ' +
        '(filterGroups[0].filters[1].value with operator LTE). Needs param.',
    ).optional(),
    step: z
      .string()
      .refine(positiveDuration, 'an ISO 8601 duration in weeks, days, hours, minutes or seconds, e.g. P30D')
      .optional()
      .describe(
        'Reads in windows of this length, for APIs that cap results per query or time out on long ranges: from the ' +
          'cursor (less lookbackSeconds), or start on the first sync, to now, committing the cursor after each window, ' +
          'so a long first sync resumes where it stopped and each request stays under the cap. Neighbouring windows ' +
          'share a bound; a record on it is passed on once. An ISO 8601 duration: P30D, P1W, PT6H. Needs start, ' +
          'and param and usually endParam, except on a stream with a script, which reads window.start and window.end. Keep windows small enough that one never reaches the cap, or add keyset.',
      ),
    start: text(
      'Where the first sync starts (template), a date-time such as "2006-06-01T00:00:00Z" or "{{ config.start_date }}", ' +
        'or epoch milliseconds from an expression, e.g. "{{ $millis() - $duration(\'P90D\') }}". In a partitioned ' +
        'stream it is rendered for each partition, so "{{ partition.start_date }}" starts each one at its own date. ' +
        'Required with step, so the first sync reads in windows too; otherwise leave out to send no lower bound on the ' +
        'first sync. Needs param, or a script that reads window.start: it is sent to the API, so an API that cannot filter by time takes a filter on the ' +
        'record instead, e.g. "{{ record.updated_at >= config.start_date }}". Later syncs start from the cursor instead.',
    ).optional(),
    order: z
      .enum(['asc', 'desc'])
      .optional()
      .describe(
        'The order the request returns records in, by cursorField; leave out when unsure. "asc" (oldest first, e.g. ' +
          'sort=updated&direction=asc): a long read checkpoints after every page instead of only at the end, each ' +
          'checkpoint lookbackSeconds behind the newest record read; a record older than the newest before it by more ' +
          'than lookbackSeconds ends the checkpoints and logs by how much. "desc" (newest ' +
          "first, e.g. sort=updated&direction=desc): for APIs that can sort by last-updated but not filter by it, like GitHub's " +
          'pull requests. Once there is a cursor, records older than it are dropped and reading stops after the first page ' +
          'that reaches them, so a sync costs a page or two instead of a full read; the first sync reads everything. Works with ' +
          "or without param. A record newer than an earlier one by more than lookbackSeconds means the order can't be relied " +
          'on: the read goes on to the last page and logs by how much, so lookbackSeconds can be raised to cover it; never ' +
          'remove order for that.',
      ),
    missingCursor: z
      .enum(['keep', 'skip', 'fail'])
      .default('keep')
      .describe(
        'What happens to a record whose cursorField is null or absent. "keep" (the default) passes it on; it is never ' +
          'dropped as older than the cursor and doesn\'t move it. "skip" drops it, for records the API sends before ' +
          'they are complete, such as drafts with no updated time yet, whose next change brings them in. "fail" stops ' +
          'the stream with an error naming the field, for streams where a record without its cursor means the ' +
          'cursorField is wrong.',
      ),
  })
  .meta({
    id: 'Incremental',
    description:
      'Reads only records changed since the last sync, resuming from the largest cursor value committed. Needs a primaryKey, ' +
      'so changed records update their row. Kept per partition in partitioned streams. With param, the API filters: the ' +
      'first sync sends no cursor (a query parameter is left out, and a body path keeps whatever body has there: nothing, or ' +
      'a starting value such as HubSpot\'s filter { "propertyName": "lastmodifieddate", "operator": "GTE", "value": "0" }, ' +
      "which the cursor then replaces). Without param, the API can't filter, so records older than the cursor are dropped " +
      'after reading; add order "desc" when the API can sort newest first, so reading stops early instead of reading every ' +
      'page. Records whose cursor equals the saved one are kept; missingCursor says what happens to one with none. With step, ' +
      'the cursor is committed after each window, so a stopped or failed sync resumes at the window it was in. Otherwise, ' +
      'except for order "asc", it is committed only once the stream (or partition) has been read to the end, so a ' +
      'stopped or failed sync starts over from the previous cursor.',
  })

export const keysetSchema = z
  .object({
    cap: z
      .number()
      .int()
      .min(2)
      .describe('Most records one query returns however it pages, e.g. 10000 for HubSpot search.'),
    key: text(
      'Dot path to a unique key in each record, e.g. id. The request itself must sort by it ascending (keyset adds no ' +
        "sort), e.g. HubSpot search's sorts: [{ propertyName: hs_object_id, direction: ASCENDING }] in body.",
    ),
    param: text(
      'Parameter (or body path, with in "body") that sends the last key read when the query restarts, filtering to keys ' +
        'from it on, e.g. filterGroups[0].filters[2].value with operator GTE.',
    ),
    in: target,
  })
  .meta({
    id: 'Keyset',
    description:
      'Reads past an API that stops paging after a fixed number of results per query (HubSpot search: 10,000): when the ' +
      'next page would take the query past cap, the read starts the same query again (same window, first page) with ' +
      'param set to the last key read, instead of asking for that page. The page size need not divide cap. A record the ' +
      'restarted query returns again with that key is dropped. The request sorts by key, not by the cursor, so ' +
      'incremental.order must be left out; with step, the cursor is still committed after each window.',
  })
