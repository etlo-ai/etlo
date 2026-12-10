import { afterEach, describe, expect, test } from 'bun:test'
import { TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, owner } from '../testing/harness.ts'
import type { Engine } from '../engine.ts'
import {
  invoicesConnector,
  listConnector,
  membersConnector,
  scraperEngine,
  statusOf,
} from './browser-fixtures.ts'

afterEach(cleanup)

const fixableOf = (status: Awaited<ReturnType<typeof statusOf>>) =>
  status?.streamHealth.filter((stream) => stream.fixable) ?? []

function requiredTotalConnector(origin: string) {
  const connector = listConnector(origin)
  return { ...connector, streams: connector.streams.map((stream) => ({ ...stream, required: ['total'] })) }
}

function fullReadConnector(origin: string) {
  const connector = invoicesConnector(origin)
  const { incremental: _, ...stream } = connector.streams[0]!
  return { ...connector, streams: [stream] }
}

const rowsOf = async (engine: Engine, table: string) =>
  (await engine.query(owner, `select id, total from invoices.${table} where not _deleted order by id`)).rows

describe('needs repair', () => {
  test('a record without a column its stream marks required fails the sync as needs repair, and the table keeps its rows', async () => {
    const { engine, site, connect } = await scraperEngine(requiredTotalConnector)
    await connect()
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
    const before = await rowsOf(engine, 'invoice')

    site.redesign('renamed')
    const broken = await engine.sync(owner, 'invoices')
    expect(broken).toMatchObject({ status: 'failed', error: expect.stringContaining('total') })
    const status = await statusOf(engine)
    expect(fixableOf(status)[0]).toMatchObject({ stream: 'invoice', error: expect.stringContaining('total') })
    expect(status?.state.kind).not.toBe('sign_in')
    expect(await rowsOf(engine, 'invoice')).toEqual(before)
  })

  test('a record without its primary key fails the sync as needs repair', async () => {
    const { engine, site, connect } = await scraperEngine(listConnector)
    await connect()
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })

    site.redesign('unkeyed')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })
    expect(fixableOf(await statusOf(engine))[0]).toMatchObject({
      stream: 'invoice',
      error: expect.stringContaining('primary key id'),
    })
  })

  test('a stream that had rows on its last successful sync and reads none fails the sync as needs repair', async () => {
    const { engine, site, connect } = await scraperEngine(listConnector)
    await connect()
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
    const before = await rowsOf(engine, 'invoice')

    site.redesign('emptied')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })
    expect(fixableOf(await statusOf(engine))[0]).toMatchObject({
      stream: 'invoice',
      error: expect.stringContaining('read no rows, where its last successful sync read 3'),
    })
    expect(await rowsOf(engine, 'invoice')).toEqual(before)
  })

  test('an incremental stream with nothing new since its last sync still succeeds', async () => {
    const { engine, connect } = await scraperEngine()
    await connect()
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded', records: 3 })
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded', records: 0 })
  })

  test('a request whose response lost a path the mapping read when the connector was tested fails the sync, saying the shape before and after', async () => {
    const { engine, site, connect } = await scraperEngine(fullReadConnector)
    await connect()
    expect(await engine.testConnector(owner, 'invoices')).toMatchObject({ status: 'tested' })
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })

    site.redesign('renamed')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })
    const repair = fixableOf(await statusOf(engine))[0]
    expect(repair?.stream).toBe('invoice')
    expect(repair?.error).toContain('no longer has total, which the mapping reads')
    expect(repair?.error).toContain(
      'Tested: id (number), number (string), total (number), updated_at (string). ' +
        'Now: amount (number), customer (string), id (number), number (string), updated_at (string)',
    )
  })

  test('a request whose response still has a path but of another type than when tested fails the sync, saying which', async () => {
    const { engine, site, connect } = await scraperEngine(fullReadConnector)
    await connect()
    expect(await engine.testConnector(owner, 'invoices')).toMatchObject({ status: 'tested' })
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })

    site.redesign('retyped')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })
    const repair = fixableOf(await statusOf(engine))[0]
    expect(repair?.stream).toBe('invoice')
    expect(repair?.error).toContain('total is a string, where it was a number when tested')
  })

  test('a stream repaired to read the new field syncs again, held only to the paths it still reads', async () => {
    const { engine, site, connect } = await scraperEngine(fullReadConnector)
    await connect()
    await engine.testConnector(owner, 'invoices')
    await engine.sync(owner, 'invoices')
    site.redesign('renamed')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })

    const connector = fullReadConnector(site.origin)
    const [stream] = connector.streams
    await engine.saveConnector(owner, { ...connector, streams: [{ ...stream, fields: { total: 'amount' } }] })
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded', records: 3 })
    expect(fixableOf(await statusOf(engine))).toEqual([])
  })

  test('a response whose records moved fails the sync as needs repair, naming where they were', async () => {
    const { engine, site, connect } = await scraperEngine(fullReadConnector)
    await connect()
    await engine.testConnector(owner, 'invoices')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })

    site.redesign('wrapped')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'failed' })
    expect(fixableOf(await statusOf(engine))[0]?.error).toContain(
      'no longer has its records at invoices; its top level has data',
    )
  })

  test('a connector never tested holds its responses to no shape', async () => {
    const { engine, site, connect } = await scraperEngine(fullReadConnector)
    await connect()
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded' })
    site.redesign('renamed')
    expect(await engine.sync(owner, 'invoices')).toMatchObject({ status: 'succeeded', records: 3 })
  })

  test('a sign-in failure is not a repair', async () => {
    const { engine, connect } = await scraperEngine(membersConnector)
    await connect(new TestBrowserHost())
    await engine.sync(owner, 'invoices')
    const status = await statusOf(engine)
    expect(status?.state.kind).toBe('sign_in')
    expect(fixableOf(status)).toEqual([])
  })
})
