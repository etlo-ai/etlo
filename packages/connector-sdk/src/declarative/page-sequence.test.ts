import { expect, test } from 'bun:test'
import { PageSequence, type PageRequest } from './page-sequence.ts'
import type { StreamSpec } from './spec.ts'

type Pagination = StreamSpec['pagination']

function firstRequest(body?: Record<string, unknown>): PageRequest {
  return { url: new URL('https://api.test/items?since=2026-01-01'), body }
}

const response = (json: unknown = {}, headers: Record<string, string> = {}) => ({
  json,
  headers: new Headers(headers),
})

const query = (req: PageRequest | null) => req && Object.fromEntries(req.url.searchParams)

test('page pagination counts pages from start, and a short page is the last', async () => {
  const pagination: Pagination = {
    type: 'page',
    param: 'page',
    start: 1,
    sizeParam: 'per_page',
    size: 2,
    in: 'query',
  }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  expect(query(pages.first)).toEqual({ since: '2026-01-01', page: '1', per_page: '2' })

  const second = await pages.page(response(), [{ id: 1 }, { id: 2 }]).next()
  expect(query(second)).toEqual({ since: '2026-01-01', page: '2', per_page: '2' })
  const third = await pages.page(response(), [{ id: 3 }, { id: 4 }]).next()
  expect(third?.url.searchParams.get('page')).toBe('3')
  expect(await pages.page(response(), [{ id: 5 }]).next()).toBeNull()
})

test('offset pagination moves by the items read, and a page shorter than the limit is the last', async () => {
  const pagination: Pagination = {
    type: 'offset',
    param: 'offset',
    limitParam: 'limit',
    limit: 2,
    in: 'query',
  }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  expect(query(pages.first)).toEqual({ since: '2026-01-01', offset: '0', limit: '2' })

  expect(query(await pages.page(response(), [{ id: 1 }, { id: 2 }]).next())).toEqual({
    since: '2026-01-01',
    offset: '2',
    limit: '2',
  })
  const third = await pages.page(response(), [{ id: 3 }, { id: 4 }]).next()
  expect(third?.url.searchParams.get('offset')).toBe('4')
  expect(await pages.page(response(), [{ id: 5 }]).next()).toBeNull()
})

test('cursor pagination sends the token back, until the token or the page is empty', async () => {
  const pagination: Pagination = { type: 'cursor', path: 'meta.next', param: 'cursor', in: 'query' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  expect(query(pages.first)).toEqual({ since: '2026-01-01' })

  const second = await pages.page(response({ meta: { next: 'abc' } }), [{ id: 1 }]).next()
  expect(query(second)).toEqual({ since: '2026-01-01', cursor: 'abc' })
  expect(await pages.page(response({ meta: { next: '' } }), [{ id: 2 }]).next()).toBeNull()

  const again = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  expect(await again.page(response({ meta: { next: 'abc' } }), []).next()).toBeNull()
})

test('a cursor token in a body keeps its type when it is a number', async () => {
  const pagination: Pagination = { type: 'cursor', path: 'next', param: 'variables.after', in: 'body' }
  const request = firstRequest({ query: 'q', variables: {} })
  const pages = new PageSequence({ label: 'items', pagination, request })

  const second = await pages.page(response({ next: 42 }), [{ id: 1 }]).next()
  expect(second?.body).toEqual({ query: 'q', variables: { after: 42 } })
  expect(request.body).toEqual({ query: 'q', variables: {} })
})

test('next_url pagination follows the URL in the body, relative to the page, and sends the body again', async () => {
  const pagination: Pagination = { type: 'next_url', path: 'links.next' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest({ q: 1 }) })

  const second = await pages.page(response({ links: { next: '/items?page=2' } }), [{ id: 1 }]).next()
  expect(second?.url.toString()).toBe('https://api.test/items?page=2')
  expect(second?.body).toEqual({ q: 1 })
  expect(await pages.page(response({ links: { next: null } }), [{ id: 2 }]).next()).toBeNull()
})

test('link_header pagination follows rel="next" in the Link header', async () => {
  const pagination: Pagination = { type: 'link_header' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  const link = '<https://api.test/items?page=1>; rel="prev", <https://api.test/items?page=3>; rel="next"'

  const next = await pages.page(response({}, { link }), [{ id: 1 }]).next()
  expect(next?.url.toString()).toBe('https://api.test/items?page=3')
  expect(await pages.page(response(), [{ id: 2 }]).next()).toBeNull()
})

test('hasMorePath false ends a full page, true or "true" or missing does not', async () => {
  const hasMorePath = 'pageInfo.hasNextPage'
  const variants: Pagination[] = [
    { type: 'page', param: 'page', start: 1, size: 1, in: 'query', hasMorePath },
    { type: 'offset', param: 'offset', limitParam: 'limit', limit: 1, in: 'query', hasMorePath },
    { type: 'cursor', path: 'pageInfo.endCursor', param: 'after', in: 'query', hasMorePath },
  ]
  for (const pagination of variants) {
    const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
    const more = (hasNextPage: unknown, endCursor = 'c') => ({ pageInfo: { hasNextPage, endCursor } })
    expect(await pages.page(response(more(true, 'c1')), [{ id: 1 }]).next()).not.toBeNull()
    expect(await pages.page(response(more('true', 'c2')), [{ id: 2 }]).next()).not.toBeNull()
    expect(await pages.page(response(more(undefined, 'c3')), [{ id: 3 }]).next()).not.toBeNull()
    expect(await pages.page(response(more('false')), [{ id: 4 }]).next()).toBeNull()

    const last = new PageSequence({ label: 'items', pagination, request: firstRequest() })
    expect(await last.page(response(more(false)), [{ id: 1 }]).next()).toBeNull()
  }
})

const ids = (...values: number[]) => values.map((id) => ({ id }))

test('keyset restarts the query from the last key before a page would pass the cap, at offset 0', async () => {
  const pagination: Pagination = {
    type: 'offset',
    param: 'offset',
    limitParam: 'limit',
    limit: 2,
    in: 'query',
  }
  const keyset = { cap: 4, key: 'id', param: 'minId', in: 'query' as const }
  const pages = new PageSequence({ label: 'items', pagination, keyset, request: firstRequest() })

  expect(query(await pages.page(response(), ids(1, 2)).next())).toEqual({
    since: '2026-01-01',
    offset: '2',
    limit: '2',
  })
  const restart = pages.page(response(), ids(3, 4))
  expect(restart.items).toEqual(ids(3, 4))
  expect(query(await restart.next())).toEqual({ since: '2026-01-01', offset: '0', limit: '2', minId: '4' })
  expect(pages.restarts).toBe(1)

  const after = pages.page(response(), ids(4, 5))
  expect(after.items).toEqual(ids(5))
  expect(query(await after.next())).toEqual({ since: '2026-01-01', offset: '2', limit: '2', minId: '4' })
})

test('a restarted keyset query drops its boundary record when the key comes back as a string', async () => {
  const pagination: Pagination = { type: 'page', param: 'page', start: 1, size: 2, in: 'query' }
  const keyset = { cap: 2, key: 'id', param: 'minId', in: 'query' as const }
  const pages = new PageSequence({ label: 'items', pagination, keyset, request: firstRequest() })

  await pages.page(response(), ids(1, 2)).next()
  expect(pages.restarts).toBe(1)
  const after = pages.page(response(), [{ id: '2' }, { id: '3' }])
  expect(after.items).toEqual([{ id: '3' }])
})

test('a keyset restart goes back to the start page, and a body key keeps its type', async () => {
  const pagination: Pagination = { type: 'page', param: 'page', start: 1, size: 2, in: 'body' }
  const keyset = { cap: 5, key: 'id', param: 'filter.minId', in: 'body' as const }
  const pages = new PageSequence({ label: 'items', pagination, keyset, request: firstRequest({}) })
  expect(pages.first.body).toEqual({ page: 1 })

  expect((await pages.page(response(), ids(1, 2)).next())?.body).toEqual({ page: 2 })
  expect((await pages.page(response(), ids(3, 4)).next())?.body).toEqual({ page: 1, filter: { minId: 4 } })
  expect((await pages.page(response(), ids(4, 5)).next())?.body).toEqual({ page: 2, filter: { minId: 4 } })
  expect(pages.restarts).toBe(1)
})

test('a keyset read under the cap never restarts, and its last page ends it', async () => {
  const pagination: Pagination = {
    type: 'offset',
    param: 'offset',
    limitParam: 'limit',
    limit: 2,
    in: 'query',
  }
  const keyset = { cap: 10, key: 'id', param: 'minId', in: 'query' as const }
  const pages = new PageSequence({ label: 'items', pagination, keyset, request: firstRequest() })

  const second = await pages.page(response(), ids(1, 2)).next()
  expect(second?.url.searchParams.get('minId')).toBeNull()
  expect(await pages.page(response(), ids(3)).next()).toBeNull()
  expect(pages.restarts).toBe(0)
})

test('a keyset restart that makes no progress fails, saying what to check', async () => {
  const pagination: Pagination = {
    type: 'offset',
    param: 'offset',
    limitParam: 'limit',
    limit: 2,
    in: 'query',
  }
  const keyset = { cap: 2, key: 'id', param: 'minId', in: 'query' as const }
  const message =
    'items: the API stops after 2 records per query, and restarting from the last key made no progress: check that ' +
    'the records have keyset.key "id" and the request sorts by it ascending'

  const missing = new PageSequence({ label: 'items', pagination, keyset, request: firstRequest() })
  await expect(missing.page(response(), [{ name: 'a' }, { name: 'b' }]).next()).rejects.toThrow(message)

  const stuck = new PageSequence({ label: 'items', pagination, keyset, request: firstRequest() })
  await stuck.page(response(), ids(1, 2)).next()
  await expect(stuck.page(response(), ids(2, 2)).next()).rejects.toThrow(message)
})

test('a page whose next request is never asked for neither counts nor fails a keyset restart', async () => {
  const pagination: Pagination = { type: 'page', param: 'page', start: 1, size: 2, in: 'query' }
  const keyset = { cap: 3, key: 'id', param: 'minId', in: 'query' as const }
  const sequence = () => new PageSequence({ label: 'items', pagination, keyset, request: firstRequest() })

  const ended = sequence()
  expect(ended.page(response(), ids(1, 2)).items).toEqual(ids(1, 2))
  expect(ended.restarts).toBe(0)
  expect(sequence().page(response(), [{ name: 'a' }, { name: 'b' }]).items).toEqual([
    { name: 'a' },
    { name: 'b' },
  ])

  const read = sequence()
  expect(query(await read.page(response(), ids(1, 2)).next())).toEqual({
    since: '2026-01-01',
    page: '1',
    minId: '2',
  })
  expect(read.restarts).toBe(1)
})

test('no pagination reads one page', async () => {
  const pages = new PageSequence({ label: 'items', pagination: { type: 'none' }, request: firstRequest() })
  expect(query(pages.first)).toEqual({ since: '2026-01-01' })
  expect(await pages.page(response(), [{ id: 1 }]).next()).toBeNull()
})

test("later pages send their own params, and a keyset restart's first page the first page's again", async () => {
  const pagination: Pagination = { type: 'page', param: 'page', start: 1, size: 2, in: 'query' }
  const keyset = { cap: 4, key: 'id', param: 'minId', in: 'query' as const }
  const request = { url: new URL('https://api.test/items?order=asc&view=full'), body: undefined }
  const laterParams = { order: null, view: 'brief' }
  const pages = new PageSequence({ label: 'items', pagination, keyset, request, laterParams })

  expect(query(await pages.page(response(), ids(1, 2)).next())).toEqual({ view: 'brief', page: '2' })
  const restart = await pages.page(response(), ids(3, 4)).next()
  expect(query(restart)).toEqual({ order: 'asc', view: 'full', page: '1', minId: '4' })
  expect(query(await pages.page(response(), ids(4, 5)).next())).toEqual({
    view: 'brief',
    page: '2',
    minId: '4',
  })
})

test('a next URL can be an expression, and none ends the read', async () => {
  const pagination: Pagination = { type: 'next_url', url: '{{ response.meta.next ?: response.next_uri }}' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  const second = await pages.page(response({ meta: {}, next_uri: '/items?p=2' }), ids(1)).next()
  expect(second?.url.toString()).toBe('https://api.test/items?p=2')
  expect(await pages.page(response({ meta: { next: null } }), ids(2)).next()).toBeNull()
})

test('a computed token reads the settings and the partition, keeps its type in a body, and fails naming its path', async () => {
  const pagination: Pagination = {
    type: 'cursor',
    token: '{{ {"after": lastRecord.id, "org": partition.org, "size": $number(config.size)} }}',
    param: 'variables.page',
    in: 'body',
  }
  const expressions = {
    input: { config: { size: '50' }, secrets: { token: 'sekrit-value' }, partition: { org: 'acme' } },
    at: 'streams.items',
  }
  const request = firstRequest({ variables: {} })
  const pages = new PageSequence({ label: 'items', pagination, request, expressions })
  const next = await pages.page(response(), ids(7)).next()
  expect(next?.body).toEqual({ variables: { page: { after: 7, org: 'acme', size: 50 } } })

  const failing: Pagination = {
    type: 'cursor',
    token: '{{ $number(secrets.token) }}',
    param: 'after',
    in: 'query',
  }
  const broken = new PageSequence({
    label: 'items',
    pagination: failing,
    request: firstRequest(),
    expressions,
  })
  const error = await broken
    .page(response(), ids(1))
    .next()
    .then(
      () => '',
      (thrown: unknown) => String(thrown),
    )
  expect(error).toContain('streams.items.pagination.token: ')
  expect(error).not.toContain('sekrit-value')
})

test('a cursor token can be an expression over the last record, the response and its headers', async () => {
  const fromLast: Pagination = { type: 'cursor', token: '{{ lastRecord.id }}', param: 'after', in: 'query' }
  const pages = new PageSequence({ label: 'items', pagination: fromLast, request: firstRequest() })
  expect(query(await pages.page(response(), ids(1, 2)).next())).toEqual({ since: '2026-01-01', after: '2' })
  expect(await pages.page(response(), []).next()).toBeNull()

  const arithmetic: Pagination = {
    type: 'cursor',
    token: '{{ response.startAt + response.maxResults }}',
    param: 'startAt',
    in: 'query',
  }
  const counted = new PageSequence({ label: 'items', pagination: arithmetic, request: firstRequest() })
  const page = response({ startAt: 0, maxResults: 50 })
  expect(query(await counted.page(page, ids(1)).next())).toEqual({ since: '2026-01-01', startAt: '50' })

  const header: Pagination = { type: 'cursor', token: '{{ headers.`x-next` }}', param: 'cursor', in: 'query' }
  const byHeader = new PageSequence({ label: 'items', pagination: header, request: firstRequest() })
  const next = await byHeader.page(response({}, { 'X-Next': 'abc' }), ids(1)).next()
  expect(query(next)).toEqual({ since: '2026-01-01', cursor: 'abc' })
  expect(await byHeader.page(response(), ids(2)).next()).toBeNull()
})

test('a next-page token the API already sent fails the read instead of paging until maxPages', async () => {
  const pagination: Pagination = { type: 'cursor', path: 'next', param: 'cursor', in: 'query' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })

  await pages.page(response({ next: 'abc' }), ids(1)).next()
  await pages.page(response({ next: 'def' }), ids(2)).next()
  await expect(pages.page(response({ next: 'abc' }), ids(3)).next()).rejects.toThrow(
    'items: the API gave a next-page token or URL it already gave, so paging would loop',
  )
})

test('a page with the same records as the one before it fails the read, as an offset past what the API serves does', async () => {
  const pagination: Pagination = {
    type: 'offset',
    param: 'offset',
    limitParam: 'limit',
    limit: 2,
    in: 'query',
  }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })

  await pages.page(response(), ids(1, 2)).next()
  await pages.page(response(), ids(3, 4)).next()
  await expect(pages.page(response(), ids(3, 4)).next()).rejects.toThrow(
    'items: the API answered with the same records as an earlier page, so paging would loop',
  )
})

const offsetPaging: Pagination = {
  type: 'offset',
  param: 'offset',
  limitParam: 'limit',
  limit: 2,
  in: 'query',
}

test('an API that alternates between two pages fails the read on the first page it sends again', async () => {
  const pages = new PageSequence({ label: 'items', pagination: offsetPaging, request: firstRequest() })

  await pages.page(response(), ids(1, 2)).next()
  await pages.page(response(), ids(3, 4)).next()
  await expect(pages.page(response(), ids(1, 2)).next()).rejects.toThrow(
    'items: the API answered with the same records as an earlier page, so paging would loop',
  )
})

test("an API that sends the first page's records in another order fails the read the same way", async () => {
  const pages = new PageSequence({ label: 'items', pagination: offsetPaging, request: firstRequest() })

  await pages.page(response(), ids(1, 2, 3)).next()
  await expect(pages.page(response(), ids(3, 1, 2)).next()).rejects.toThrow(
    'items: the API answered with the same records as an earlier page, so paging would loop',
  )
})

test('a token-paged read may send the records of a page before the last again: only the page before it is a repeat', async () => {
  const pagination: Pagination = { type: 'cursor', path: 'next', param: 'cursor', in: 'query' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })
  const open = [{ status: 'open' }]
  const closed = [{ status: 'closed' }]

  await pages.page(response({ next: 'a' }), open).next()
  await pages.page(response({ next: 'b' }), closed).next()
  expect(query(await pages.page(response({ next: 'c' }), open).next())).toEqual({
    since: '2026-01-01',
    cursor: 'c',
  })
  await expect(pages.page(response({ next: 'd' }), open).next()).rejects.toThrow(
    'items: the API answered with the same records as an earlier page, so paging would loop',
  )
})

test('empty pages in a row are no repeat: an API can page through a filter that matches nothing yet', async () => {
  const pagination: Pagination = { type: 'next_url', path: 'next' }
  const pages = new PageSequence({ label: 'items', pagination, request: firstRequest() })

  expect(await pages.page(response({ next: '/items?page=2' }), []).next()).not.toBeNull()
  expect(await pages.page(response({ next: '/items?page=3' }), []).next()).not.toBeNull()
  expect(await pages.page(response({}), ids(1)).next()).toBeNull()
})
