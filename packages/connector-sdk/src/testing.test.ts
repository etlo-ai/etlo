import { expect, test } from 'bun:test'
import { connectorFromSpec, parseConnectorSpec } from './declarative/interpreter.ts'
import { testConnector } from './testing.ts'
import { noDial, defineConnector, type ConnectorContext, type RequestLimits } from './connector.ts'
import spacex from './fixtures/spacex.json'

const cloudflare522 = () =>
  new Response(
    '<!DOCTYPE html>\n<html class="no-js" lang="en-US">\n<head>\n<title>spacexdata.com | 522: Connection timed out</title>\n</head><body>…</body></html>',
    { status: 522, headers: { 'content-type': 'text/html; charset=UTF-8', 'retry-after': '120' } },
  )

const hung = (init?: RequestInit) =>
  new Promise<Response>((_, reject) =>
    init?.signal?.addEventListener('abort', () => reject(init.signal!.reason), { once: true }),
  )

function spacexConnector() {
  const parsed = parseConnectorSpec(spacex)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return connectorFromSpec(parsed.spec)
}

function context(
  fetch: (url: string, init?: RequestInit) => Promise<Response>,
  {
    signal = new AbortController().signal,
    requestLimits,
  }: { signal?: AbortSignal; requestLimits?: RequestLimits } = {},
) {
  const urls: string[] = []
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: ((url: string, init?: RequestInit) => {
      urls.push(url)
      return fetch(url, init)
    }) as typeof globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal,
    ...(requestLimits ? { requestLimits } : {}),
  }
  return { ctx, urls }
}

test('a test against an API that is down behind Cloudflare fails at once, says why and skips the other streams', async () => {
  const { ctx, urls } = context(async () => cloudflare522())
  const progress: string[] = []
  const started = performance.now()
  const result = await testConnector(spacexConnector(), ctx, { progress: (line) => progress.push(line) })

  expect(performance.now() - started).toBeLessThan(2_000)
  expect(urls).toEqual(['https://api.spacexdata.com/v4/launches'])
  expect(result.ok).toBe(false)
  expect(result.streams.map((s) => [s.stream, s.error])).toEqual([
    [
      'launches',
      'HTTP 522 from https://api.spacexdata.com/v4/launches (Cloudflare: the origin server timed out): ' +
        'the server asked to wait 2 min before retrying, longer than the 10 s a connector test waits. ' +
        'The API looks down; try again later.',
    ],
    [
      'rockets',
      'Not tested: the API was down while testing launches (see its error). Test again once it responds.',
    ],
    [
      'launchpads',
      'Not tested: the API was down while testing launches (see its error). Test again once it responds.',
    ],
  ])
  expect(progress).toEqual(['Reading launches'])
})

test('retries during a test are reported as progress and capped at one', async () => {
  const { ctx, urls } = context(async () => new Response('error code: 525', { status: 525 }))
  const progress: string[] = []
  const result = await testConnector(spacexConnector(), ctx, { progress: (line) => progress.push(line) })

  expect(urls).toEqual(['https://api.spacexdata.com/v4/launches', 'https://api.spacexdata.com/v4/launches'])
  expect(progress).toEqual([
    'Reading launches',
    'HTTP 525 from https://api.spacexdata.com/v4/launches (Cloudflare: the SSL handshake with the origin server failed); retrying in 500 ms (retry 1 of 1)',
  ])
  expect(result.streams[0]!.error).toBe(
    'HTTP 525 from https://api.spacexdata.com/v4/launches (Cloudflare: the SSL handshake with the origin server failed) after 2 attempts. ' +
      'The API looks down; try again later. Response: error code: 525',
  )
  expect(result.streams[0]!.warnings).toEqual([progress[1]!])
})

test('a test against an API that never answers times out and skips the other streams', async () => {
  const { ctx, urls } = context(async (_, init) => hung(init), {
    requestLimits: { retries: 0, timeoutMs: 50, maxRetryAfterMs: 10_000, run: 'a connector test' },
  })
  const result = await testConnector(spacexConnector(), ctx)

  expect(urls).toHaveLength(1)
  expect(result.streams[0]!.error).toBe(
    "Request to https://api.spacexdata.com/v4/launches timed out after 50 ms. The API isn't responding; try again later.",
  )
  expect(result.streams[1]!.error).toStartWith('Not tested: the API was down while testing launches')
})

test('a stream that fails with a client error does not stop the others from being tested', async () => {
  const { ctx, urls } = context(async (url) =>
    url.endsWith('/launches') ? new Response('not found', { status: 404 }) : Response.json([{ id: 'x' }]),
  )
  const result = await testConnector(spacexConnector(), ctx)

  expect(urls).toHaveLength(3)
  expect(result.streams.map((s) => [s.stream, s.error, s.records])).toEqual([
    ['launches', 'HTTP 404 from https://api.spacexdata.com/v4/launches: not found', 0],
    ['rockets', null, 1],
    ['launchpads', null, 1],
  ])
})

test('stopping a test cancels the request in flight, sends no more, and says which stream it stopped in', async () => {
  const controller = new AbortController()
  const { ctx, urls } = context(
    async (_, init) => {
      setTimeout(() => controller.abort(new Error('Test stopped')), 20)
      return hung(init)
    },
    { signal: controller.signal },
  )
  const started = performance.now()
  const result = await testConnector(spacexConnector(), ctx)

  expect(performance.now() - started).toBeLessThan(1_000)
  expect(urls).toHaveLength(1)
  expect(result.streams.map((s) => s.error)).toEqual([
    'Test stopped',
    'Not tested: the test stopped while reading launches (see its error).',
    'Not tested: the test stopped while reading launches (see its error).',
  ])
})

function crmConnector(extra: Record<string, unknown>) {
  const parsed = parseConnectorSpec({
    id: 'crm',
    name: 'CRM',
    hosts: ['crm.test'],
    baseUrl: 'https://crm.test',
    streams: [
      {
        name: 'deal',
        path: '/deals',
        records: 'results',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: { id: { type: 'string' }, updated: { type: 'string', format: 'date-time' } },
        },
        ...extra,
      },
    ],
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return connectorFromSpec(parsed.spec)
}

const windows = (start: string) => ({
  incremental: { cursorField: 'updated', param: 'from', endParam: 'to', step: 'P1D', start },
})

test('a read that keeps requesting without records, like empty windows, stops at its request budget', async () => {
  const { ctx, urls } = context(async () => Response.json({ results: [] }))
  const result = await testConnector(crmConnector(windows('2006-06-01T00:00:00Z')), ctx)
  const [deal] = result.streams
  expect(deal!.error).toBeNull()
  expect(deal!.complete).toBe(false)
  expect(urls).toHaveLength(9)
  expect(deal!.warnings.filter((warning) => warning.includes('records'))).toEqual([
    'No records in the 9 requests the test makes before it stops; a sync reads on. A stream read in windows ' +
      '(step) may have empty windows from its start before the first record.',
  ])
})

test('a record on the bound two windows share is passed on once, so it reads as no duplicate key', async () => {
  const start = Date.now() - 2.5 * 86_400_000
  const bound = new Date(start + 86_400_000).toISOString()
  const { ctx } = context(async (url) => {
    const params = new URL(url).searchParams
    const covers = params.get('from')! <= bound && bound <= params.get('to')!
    return Response.json({ results: covers ? [{ id: '1', updated: bound }] : [] })
  })
  const result = await testConnector(crmConnector(windows(new Date(start).toISOString())), ctx)
  const [deal] = result.streams
  expect(deal!.records).toBe(1)
  expect(deal!.warnings.filter((warning) => warning.includes('primary key'))).toEqual([])
  expect(deal!.warnings).toContain('streams.deal: read 3 windows')
})

test('a test reads a page of tombstones first, so a read the page budget ends still shows them', async () => {
  const { ctx, urls } = context(async (url) => {
    if (url.includes('archived=true')) return Response.json({ results: [{ id: '9' }] })
    const page = Number(new URL(url).searchParams.get('page'))
    return Response.json({ results: [{ id: `${page}a` }, { id: `${page}b` }] })
  })
  const connector = crmConnector({
    pagination: { type: 'page', param: 'page', size: 2 },
    tombstones: { params: { archived: 'true' } },
  })
  const result = await testConnector(connector, ctx)
  const [deal] = result.streams
  expect(urls[0]).toContain('archived=true')
  expect(deal!.complete).toBe(false)
  expect(deal!.warnings).toContain('streams.deal: read 1 tombstone')
})

async function keysetTombstones(archived: Record<string, unknown>[]) {
  const { ctx, urls } = context(async (url) => {
    if (url.includes('archived=true')) return Response.json({ results: archived })
    return Response.json({ results: [{ id: '1', seq: 1 }] })
  })
  const connector = crmConnector({
    pagination: { type: 'page', param: 'page', size: 2 },
    keyset: { cap: 3, key: 'seq', param: 'minSeq', in: 'query' },
    tombstones: { params: { archived: 'true' } },
  })
  const result = await testConnector(connector, ctx)
  return { deal: result.streams[0]!, tombstoneRequests: urls.filter((url) => url.includes('archived=true')) }
}

test("a test run's one page of tombstones counts no keyset restart it won't send", async () => {
  const { deal, tombstoneRequests } = await keysetTombstones([
    { id: '8', seq: 8 },
    { id: '9', seq: 9 },
  ])
  expect(tombstoneRequests).toHaveLength(1)
  expect(deal.warnings).toContain('streams.deal: read 2 tombstones')
})

test("a test run's one page of tombstones doesn't fail a keyset restart it won't send", async () => {
  const { deal } = await keysetTombstones([{ id: '8', seq: 8 }, { id: '9' }])
  expect(deal.error).toBeNull()
  expect(deal.warnings).toContain('streams.deal: read 2 tombstones')
})

test('a read that shrugs off refused requests still ends at its request budget, since its signal aborts there', async () => {
  const { ctx, urls } = context(async () => Response.json({ results: [] }))
  const stubborn = defineConnector({
    id: 'stubborn',
    name: 'Stubborn',
    version: '1.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: 'deal', primaryKey: ['id'], syncMode: 'snapshot', columns: { id: 'VARCHAR' } },
    ],
    async *read(readCtx) {
      for (let tries = 0; !readCtx.signal.aborted && tries < 20; tries++) {
        await readCtx.fetch('https://crm.test/deals').catch(() => null)
      }
    },
  })

  const result = await testConnector(stubborn, ctx)

  expect(result.streams[0]).toMatchObject({ error: null, records: 0 })
  expect(urls).toHaveLength(9)
})

test("a test's progress lines come out with the source's secrets masked, a log quoting one included", async () => {
  const { ctx } = context(async () => Response.json([]))
  ctx.secrets = { token: 'sk-live-7d1e5c' }
  const chatty = defineConnector({
    id: 'chatty',
    name: 'Chatty',
    version: '1.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => [
      { name: 'deal', primaryKey: ['id'], syncMode: 'snapshot', columns: { id: 'VARCHAR' } },
    ],
    async *read(readCtx) {
      readCtx.log(`retrying with the token ${readCtx.secrets.token}`)
      yield { type: 'records', records: [{ id: '1' }] }
    },
  })
  const progress: string[] = []

  await testConnector(chatty, ctx, { progress: (line) => progress.push(line) })

  expect(progress).toContain('retrying with the token ***')
  expect(progress.join('\n')).not.toContain('sk-live-7d1e5c')
})

test('a discover that fails quoting a secret is reported with the secret masked', async () => {
  const { ctx } = context(async () => Response.json([]))
  ctx.secrets = { key: 'sk-live-very-secret' }
  const leaky = defineConnector({
    id: 'leaky',
    name: 'Leaky',
    version: '1.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async (discoverCtx) => {
      throw new Error(`GET https://api.test/schema?key=${discoverCtx.secrets.key} failed`)
    },
    async *read() {},
  })

  const result = await testConnector(leaky, ctx)

  expect(result.streams.map((stream) => [stream.stream, stream.error])).toEqual([
    ['(discover)', 'GET https://api.test/schema?key=*** failed'],
  ])
})

test('a discover that throws an error whose message is a number is still reported, with a secret set', async () => {
  const { ctx } = context(async () => Response.json([]))
  ctx.secrets = { key: 'sk-live-very-secret' }
  const numeric = defineConnector({
    id: 'numeric',
    name: 'Numeric',
    version: '1.0.0',
    description: 'test',
    hosts: [],
    configFields: [],
    discover: async () => {
      throw Object.assign(new Error('unused'), { message: 404 })
    },
    async *read() {},
  })

  const result = await testConnector(numeric, ctx)

  expect(result.streams.map((stream) => [stream.stream, stream.error])).toEqual([['(discover)', '404']])
})

const EXPORT_SCRIPT = `
export default async function* read({ request, log }) {
  try {
    for (let page = 1; ; page++) {
      const { body } = await request('GET', '/export/rows', { params: { page } })
      yield body
    }
  } finally {
    log('closed the export')
  }
}
`

function scriptedConnector(script: string) {
  const scripts = { 'row.js': script }
  const parsed = parseConnectorSpec(
    {
      id: 'warehouse',
      name: 'Warehouse',
      hosts: ['warehouse.test'],
      baseUrl: 'https://warehouse.test',
      streams: [
        {
          name: 'row',
          script: 'row.js',
          records: 'rows',
          primaryKey: ['id'],
          schema: {
            type: 'object',
            properties: { id: { type: 'string' }, note: { type: 'string' }, colour: { type: 'string' } },
          },
        },
      ],
    },
    scripts,
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return connectorFromSpec(parsed.spec, scripts)
}

test("the test ends a script stream after the pages it reads, so an export isn't read whole and the script's finally runs", async () => {
  const { ctx } = context(async (url) => {
    const page = new URL(url).searchParams.get('page')
    return Response.json({ rows: [{ id: `${page}a`, note: null, size: 3 }] })
  })

  const result = await testConnector(scriptedConnector(EXPORT_SCRIPT), ctx)

  const [row] = result.streams
  expect(row).toMatchObject({ error: null, complete: false, pages: 3, records: 3 })
  expect(result.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
    'GET https://warehouse.test/export/rows?page=1',
    'GET https://warehouse.test/export/rows?page=2',
    'GET https://warehouse.test/export/rows?page=3',
    'GET https://warehouse.test/export/rows?page=4',
  ])
  expect(row!.warnings).toContain('streams.row: closed the export')
})

test("a script stream's result carries the diagnostics a declarative stream's does", async () => {
  const { ctx } = context(async (url) => {
    const page = new URL(url).searchParams.get('page')
    return Response.json({ rows: [{ id: `${page}a`, note: null, size: 3 }] })
  })

  const [row] = (await testConnector(scriptedConnector(EXPORT_SCRIPT), ctx)).streams

  expect(row!.sample).toEqual([
    { id: '1a', note: null, colour: null },
    { id: '2a', note: null, colour: null },
    { id: '3a', note: null, colour: null },
  ])
  expect(row!.emptyFields).toEqual(['note'])
  expect(row!.unmappedFields).toEqual(['size'])
  expect(row!.inferredSchema?.properties).toEqual({
    id: { type: 'string' },
    note: { type: ['null', 'string'] },
    size: { type: 'integer' },
  })
  expect(row!.warnings).toContain("Not in the API's response: colour. Check the field paths.")
})

test('a script that runs out of the test request budget ends with no error reported for it', async () => {
  const { ctx, urls } = context(async () => Response.json({ status: 'running' }))
  const polling = `
export default async function* read({ request }) {
  for (;;) {
    const { body } = await request('GET', '/export/status')
    if (body.status === 'done') yield body
  }
}
`

  const [row] = (await testConnector(scriptedConnector(polling), ctx)).streams

  expect(row).toMatchObject({ error: null, records: 0, complete: false })
  expect(urls).toHaveLength(9)
})
