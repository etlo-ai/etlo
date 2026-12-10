import { connectBrowserHost, fixtureSite, TestBrowserHost } from '../testing/browser-host.ts'
import { inProcess, openTestEngine, owner, serveTestEngine, workspaceOf } from '../testing/harness.ts'
import { oneRowConnector } from '../testing/sync-reset.ts'
import type { Engine } from '../engine.ts'
import type { BrowserHost } from './protocol.ts'

export const PACE_MS = 250

export function invoicesConnector(origin: string) {
  return {
    id: 'invoices',
    name: 'Invoices',
    transport: 'browser',
    browser: { startPage: `${origin}/`, delayMs: PACE_MS },
    hosts: ['127.0.0.1'],
    baseUrl: origin,
    streams: [
      {
        name: 'invoice',
        path: '/api/invoices',
        records: 'invoices',
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'integer' },
            number: { type: 'string' },
            total: { type: 'number' },
            updated_at: { type: 'string', format: 'date-time' },
          },
        },
        pagination: { type: 'page', param: 'page', size: 2 },
        incremental: { cursorField: 'updated_at', param: 'since', format: 'iso', lookbackSeconds: 0 },
      },
    ],
  }
}

export function membersConnector(origin: string) {
  const invoices = invoicesConnector(origin)
  const [stream] = invoices.streams
  return {
    ...invoices,
    browser: {
      startPage: `${origin}/members`,
      delayMs: PACE_MS,
      signedIn: { page: `${origin}/members`, loginPath: '/login' },
    },
    streams: [{ ...stream, path: '/api/members/invoices' }],
  }
}

export async function scraperEngine(
  connectorFor: (origin: string) => object = invoicesConnector,
  browserPaceMs?: number,
) {
  const site = fixtureSite()
  const engine = await openTestEngine({
    ...inProcess([oneRowConnector('fast')]),
    allowPrivateNetwork: true,
    browserPaceMs,
  })
  await engine.saveConnector(owner, connectorFor(site.origin))
  await workspaceOf(engine).saveSource({
    id: 'invoices',
    name: 'Invoices',
    connector: 'invoices',
    config: {},
  })
  const server = serveTestEngine(engine, 'launch-token')
  const connect = (host: BrowserHost = new TestBrowserHost()) =>
    connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', host)
  return { engine, site, connect }
}

export const invoices = async (engine: Engine) =>
  (await engine.query(owner, 'select id, number, total from invoices.invoice order by id')).rows

export const statusOf = async (engine: Engine, id = 'invoices') =>
  (await engine.sourceStatuses(owner)).find((source) => source.id === id)

const LIST_PAGE = {
  waitFor: 'table.invoices',
  items: 'table.invoices tbody tr',
  fields: { id: { attribute: 'data-id' }, number: 'td.number', total: 'td.total' },
}

const INVOICE_SCHEMA = {
  type: 'object',
  properties: { id: { type: 'integer' }, number: { type: 'string' }, total: { type: 'number' } },
}

export const LIST_STREAM = {
  name: 'invoice',
  path: '/invoices',
  primaryKey: ['id'],
  schema: INVOICE_SCHEMA,
  page: { ...LIST_PAGE, next: 'a[rel=next]' },
}

export function listConnector(origin: string) {
  const numbered = {
    ...LIST_STREAM,
    name: 'numbered',
    page: LIST_PAGE,
    pagination: { type: 'page', param: 'page' },
  }
  return { ...invoicesConnector(origin), streams: [LIST_STREAM, numbered] }
}
