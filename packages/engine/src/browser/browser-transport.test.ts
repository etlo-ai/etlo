import { afterEach, expect, test } from 'bun:test'
import { TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, owner, workspaceOf } from '../testing/harness.ts'
import type { HostSessionOptions } from './protocol.ts'
import { invoices, invoicesConnector, PACE_MS, scraperEngine } from './browser-fixtures.ts'

afterEach(cleanup)

class HeldHost extends TestBrowserHost {
  readonly partitions: string[] = []
  private readonly arrived = Promise.withResolvers<void>()
  private readonly released = Promise.withResolvers<void>()
  private first = true

  get reached() {
    return this.arrived.promise
  }

  release() {
    this.released.resolve()
  }

  override async open(session: string, options: HostSessionOptions) {
    this.partitions.push(options.partition)
    await super.open(session, options)
  }

  override async navigate(session: string, url: string) {
    if (this.first) {
      this.first = false
      this.arrived.resolve()
      await this.released.promise
    }
    return super.navigate(session, url)
  }
}

test('a browser connector syncs typed rows through the host, and a second sync reads only newer records', async () => {
  const { engine, site, connect } = await scraperEngine()
  await connect()

  const first = await engine.sync(owner, 'invoices')
  expect(first).toMatchObject({ status: 'succeeded', records: 3 })
  expect(await invoices(engine)).toEqual([
    { id: 1, number: 'INV-1', total: 120.5 },
    { id: 2, number: 'INV-2', total: 80 },
    { id: 3, number: 'INV-3', total: 42.25 },
  ])

  site.put({ id: 2, number: 'INV-2', total: 95, updated_at: '2026-10-05T09:00:00Z', customer: 'Globex' })
  site.put({ id: 4, number: 'INV-4', total: 10, updated_at: '2026-10-06T09:00:00Z', customer: 'Hooli' })
  const second = await engine.sync(owner, 'invoices')
  expect(second).toMatchObject({ status: 'succeeded', records: 2 })
  expect(await invoices(engine)).toEqual([
    { id: 1, number: 'INV-1', total: 120.5 },
    { id: 2, number: 'INV-2', total: 95 },
    { id: 3, number: 'INV-3', total: 42.25 },
    { id: 4, number: 'INV-4', total: 10 },
  ])
})

test("a sync's requests are sent from inside the start page, paced, and its trace lists each page and request", async () => {
  const { engine, site, connect } = await scraperEngine(invoicesConnector, PACE_MS)
  await connect()
  await engine.sync(owner, 'invoices')

  const startPage = { path: '/', withVisitorCookie: false }
  const pageOwnScript = { path: '/api/invoices', withVisitorCookie: true }
  const streamPage1 = { path: '/api/invoices', withVisitorCookie: true }
  const streamPage2 = { path: '/api/invoices', withVisitorCookie: true }
  expect(site.hits.map((hit) => ({ path: hit.path, withVisitorCookie: hit.visitor }))).toEqual([
    startPage,
    pageOwnScript,
    streamPage1,
    streamPage2,
  ])
  const trace = await engine.syncTrace(owner, 'invoices')
  const paces = trace?.entries.filter((entry) => entry.type === 'wait' && entry.reason === 'pace') ?? []
  expect(paces.length).toBeGreaterThanOrEqual(2)
  const visits = trace?.entries.flatMap((entry) =>
    entry.type === 'page' || entry.type === 'request' ? [[entry.type, entry.url, entry.status]] : [],
  )
  expect(visits).toEqual([
    ['page', `${site.origin}/`, 200],
    ['request', `${site.origin}/api/invoices`, 200],
    ['request', `${site.origin}/api/invoices`, 200],
  ])
})

test("a second website's sync waits for the first, while another source's sync runs at once", async () => {
  const { engine, connect } = await scraperEngine()
  await workspaceOf(engine).saveSource({
    id: 'more_invoices',
    name: 'More',
    connector: 'invoices',
    config: {},
  })
  await workspaceOf(engine).saveSource({ id: 'fast', name: 'Fast', connector: 'fast', config: {} })
  const host = new HeldHost()
  await connect(host)

  const first = engine.sync(owner, 'invoices')
  await host.reached
  const second = engine.sync(owner, 'more_invoices')
  expect(await engine.sync(owner, 'fast')).toMatchObject({ status: 'succeeded' })
  expect(host.partitions).toEqual(['invoices'])

  host.release()
  expect(await first).toMatchObject({ status: 'succeeded' })
  expect(await second).toMatchObject({ status: 'succeeded' })
  expect(host.partitions).toEqual(['invoices', 'more_invoices'])
})

test('with no host connected, a browser connector’s source needs the desktop app, and its syncs and tests are refused', async () => {
  const { engine, site, connect } = await scraperEngine()
  const status = async () => (await engine.sourceStatuses(owner)).find((source) => source.id === 'invoices')

  expect(await status()).toMatchObject({ state: { kind: 'needs_desktop_app' } })
  const refused = await engine.sync(owner, 'invoices')
  expect(refused).toMatchObject({
    status: 'refused',
    error: expect.stringContaining('Invoices reads a website, so it needs the desktop app'),
  })
  const tested = await engine.testConnector(owner, 'invoices')
  expect(tested).toMatchObject({ status: 'needs_desktop_app' })
  expect(site.hits).toEqual([])

  await connect()
  expect((await status())?.state).toEqual({ kind: 'never_synced' })
})

test('the overview says whether a browser host is connected, for add source’s Website entry', async () => {
  const { engine, connect } = await scraperEngine()
  expect((await engine.overview(owner)).browserHost).toBe(false)
  await connect()
  expect((await engine.overview(owner)).browserHost).toBe(true)
})
