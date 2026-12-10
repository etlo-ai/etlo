import { afterEach, expect, test } from 'bun:test'
import type { fixtureSite } from '../testing/browser-host.ts'
import { cleanup, owner, workspaceOf } from '../testing/harness.ts'
import { invoicesConnector, LIST_STREAM, listConnector, PACE_MS, scraperEngine } from './browser-fixtures.ts'

afterEach(cleanup)

function invoicePageStream(name: string, parent: string) {
  return {
    name,
    path: '/invoices/{{ partition.invoice_id }}',
    primaryKey: ['number'],
    schema: {
      type: 'object',
      properties: {
        invoice_id: { type: 'integer' },
        number: { type: 'string' },
        customer: { type: 'string' },
      },
    },
    partition: { type: 'parent', stream: parent, values: { invoice_id: 'id' } },
    page: { items: 'main.invoice', fields: { number: 'h1', customer: 'p.customer' } },
  }
}

function detailConnector(origin: string) {
  const connector = invoicesConnector(origin)
  const { incremental: _, ...requestList } = connector.streams[0]!
  return {
    ...connector,
    streams: [
      LIST_STREAM,
      { ...requestList, name: 'api_invoice' },
      invoicePageStream('invoice_page', 'invoice'),
      invoicePageStream('api_invoice_page', 'api_invoice'),
      {
        name: 'invoice_detail',
        path: '/api/invoices/{{ partition.invoice_id }}',
        records: 'invoice',
        single: true,
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            invoice_id: { type: 'integer' },
            id: { type: 'integer' },
            customer: { type: 'string' },
          },
        },
        partition: { type: 'parent', stream: 'invoice', values: { invoice_id: 'id' } },
      },
    ],
  }
}

test('a stream read from the page lands typed rows across its pages, and a second sync merges on the primary key', async () => {
  const { engine, site, connect } = await scraperEngine(listConnector)
  await connect()
  const rows = async (table: string) =>
    (
      await engine.query(
        owner,
        `select id, number, total from invoices.${table} where not _deleted order by id`,
      )
    ).rows

  expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
  const listed = [
    { id: 1, number: 'INV-1', total: 120.5 },
    { id: 2, number: 'INV-2', total: 80 },
    { id: 3, number: 'INV-3', total: 42.25 },
  ]
  expect(await rows('invoice')).toEqual(listed)
  expect(await rows('numbered')).toEqual(listed)

  site.put({ id: 2, number: 'INV-2', total: 95, updated_at: '2026-10-05T09:00:00Z', customer: 'Globex' })
  expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
  const changed = listed.map((row) => (row.id === 2 ? { ...row, total: 95 } : row))
  expect(await rows('invoice')).toEqual(changed)
  expect(await rows('numbered')).toEqual(changed)
})

test('a detail stream lands one record per row of its list, whether either reads the page or a request', async () => {
  const { engine, connect } = await scraperEngine(detailConnector)
  await connect()

  expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
  const customers = [
    { invoice_id: 1, customer: 'Acme' },
    { invoice_id: 2, customer: 'Globex' },
    { invoice_id: 3, customer: 'Initech' },
  ]
  for (const table of ['invoice_page', 'api_invoice_page', 'invoice_detail']) {
    const query = `select invoice_id, customer from invoices.${table} order by invoice_id`
    expect({ table, rows: (await engine.query(owner, query)).rows }).toEqual({ table, rows: customers })
  }
})

function searchConnector(origin: string) {
  const invoices = invoicesConnector(origin)
  const [stream] = invoices.streams
  return {
    ...invoices,
    id: 'search',
    name: 'Search',
    browser: {
      startPage: `${origin}/media`,
      delayMs: PACE_MS,
      scriptHosts: ['localhost'],
    },
    streams: [
      {
        ...stream,
        method: 'POST',
        path: '/api/search',
        body: {},
        posts: [{ path: '/api/search', reads: 'Lists invoices; changes nothing' }],
        records: 'found',
        pagination: undefined,
        incremental: undefined,
      },
    ],
  }
}

async function searchEngine() {
  const { engine, site, connect } = await scraperEngine()
  await engine.saveConnector(owner, searchConnector(site.origin))
  await connect()
  return { engine, site }
}

const posts = (site: ReturnType<typeof fixtureSite>) =>
  site.hits.filter((hit) => hit.method === 'POST').map((hit) => hit.path)

test("the add-source form gets the connector's script hosts and POSTs, for the user to confirm", async () => {
  const { engine } = await searchEngine()
  expect(await engine.sourceHosts(owner, { connector: 'search', config: {} })).toMatchObject({
    scriptHosts: ['localhost'],
    posts: [{ stream: 'invoice', path: '/api/search', reads: 'Lists invoices; changes nothing' }],
  })
})

test("a saved source's settings list its connector's script hosts and POSTs, for the user to approve again", async () => {
  const { engine } = await searchEngine()
  const approved = [{ stream: 'invoice', path: '/api/search' }]
  const input = { name: 'Search', connector: 'search', config: {}, approvedPosts: approved }
  const id = (await engine.createSource(owner, input)).result.id
  expect((await engine.sourceSettings(owner, id)).toApprove).toEqual({
    scriptHosts: ['localhost'],
    posts: [{ stream: 'invoice', path: '/api/search', reads: 'Lists invoices; changes nothing' }],
  })
})

test("a source's POSTs and script hosts are used only once its user approved them, never by a project edit", async () => {
  const { engine, site } = await searchEngine()
  await workspaceOf(engine).saveSource({
    id: 'edited_in',
    name: 'Edited in',
    connector: 'search',
    config: {},
  })
  const refused = await engine.sync(owner, 'edited_in')
  expect(refused).toMatchObject({ status: 'failed', error: expect.stringContaining('/api/search') })
  expect(posts(site)).toEqual([])
  expect(site.hits.filter((hit) => hit.host === 'localhost')).toEqual([])

  const input = {
    name: 'Approved',
    connector: 'search',
    config: {},
    confirmedScriptHosts: ['localhost'],
    approvedPosts: [{ stream: 'invoice', path: '/api/search' }],
  }
  const created = await engine.createSource(owner, input)
  const synced = await engine.sync(owner, created.result.id)
  expect(synced).toMatchObject({ status: 'succeeded', records: 3 })
  expect(posts(site)).toContain('/api/search')
  expect(site.hits.filter((hit) => hit.host === 'localhost').map((hit) => hit.path)).toContain('/lib.js')
})

test("a POST a stream lists anew is approved in the source's settings, without adding the source again", async () => {
  const { engine, site } = await searchEngine()
  const approved = [{ stream: 'invoice', path: '/api/search' }]
  const input = { name: 'Search', connector: 'search', config: {}, approvedPosts: approved }
  const id = (await engine.createSource(owner, input)).result.id
  await engine.sync(owner, id)
  const connector = searchConnector(site.origin)
  const [invoice] = connector.streams
  await engine.saveConnector(owner, { ...connector, streams: [invoice, { ...invoice, name: 'found' }] })
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'partial' })

  await engine.editSource(owner, id, {
    config: {},
    approvedPosts: [{ stream: 'found', path: '/api/search' }],
  })
  expect(await engine.sync(owner, id)).toMatchObject({ status: 'succeeded' })
  expect(posts(site)).toContain('/api/search')
})

test("when a page stream starts on the connector's startPage, the first page is read without navigating twice", async () => {
  const { engine, site, connect } = await scraperEngine(
    (origin) => ({
      ...invoicesConnector(origin),
      browser: { startPage: `${origin}/invoices`, delayMs: PACE_MS },
      streams: [LIST_STREAM],
    }),
    PACE_MS,
  )
  await connect()

  expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded', records: 3 })
  expect(site.hits.map((hit) => hit.path)).toEqual(['/invoices', '/invoices'])
  const trace = await engine.syncTrace(owner, 'invoices')
  const pages = trace?.entries.filter((entry) => entry.type === 'page').map((entry) => entry.url)
  expect(pages).toEqual([`${site.origin}/invoices`, `${site.origin}/invoices`])
  const paces = trace?.entries.filter((entry) => entry.type === 'wait' && entry.reason === 'pace') ?? []
  expect(paces).toHaveLength(1)
})
