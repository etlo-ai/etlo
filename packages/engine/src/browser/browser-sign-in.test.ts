import { afterEach, describe, expect, test } from 'bun:test'
import { TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, heldOut, holdOut, owner, streamRecordsOf, until, workspaceOf } from '../testing/harness.ts'
import type { Engine } from '../engine.ts'
import { invoices, membersConnector, scraperEngine, statusOf } from './browser-fixtures.ts'

afterEach(cleanup)

const synced = (engine: Engine) =>
  until(
    () => statusOf(engine),
    (status) => status?.syncing === false && status.lastRun?.status === 'succeeded',
  )

describe('signing in', () => {
  test('a sync of a signed-out source stops at the check with "sign in again", and Sign in carries it on', async () => {
    const { engine, site, connect } = await scraperEngine(membersConnector)
    const host = new TestBrowserHost({ user: site.user })
    await connect(host)

    const signedOut = await engine.sync(owner, 'invoices')
    expect(signedOut).toMatchObject({ status: 'failed', error: expect.stringContaining('Sign in again') })
    expect((await statusOf(engine))?.state).toEqual({ kind: 'sign_in' })
    expect(site.hits.map((hit) => hit.path)).toEqual(['/members', '/login'])

    expect(await engine.signInSource(owner, 'invoices')).toEqual({ signedIn: true })
    expect(host.signInsShown).toEqual(['invoices'])
    expect((await synced(engine))?.state.kind).not.toBe('sign_in')
    expect(await invoices(engine)).toHaveLength(3)

    site.expire()
    const expired = await engine.sync(owner, 'invoices')
    expect(expired).toMatchObject({ status: 'failed', error: expect.stringContaining('Sign in again') })
    expect((await statusOf(engine))?.state).toEqual({ kind: 'sign_in' })
  })

  test('signing in brings back every stream the source held out of its schedule', async () => {
    const withRefundsWhosePageIsGone = (origin: string) => {
      const members = membersConnector(origin)
      const [stream] = members.streams
      return { ...members, streams: [stream, { ...stream, name: 'refund', path: '/api/members/refunds' }] }
    }
    const { engine, site, connect } = await scraperEngine(withRefundsWhosePageIsGone)
    await connect(new TestBrowserHost({ user: site.user }))
    await holdOut(engine, 'invoices', 'invoice')
    await holdOut(engine, 'invoices', 'refund')

    expect(await engine.signInSource(owner, 'invoices')).toEqual({ signedIn: true })
    const ended = await until(
      () => statusOf(engine),
      (status) => status?.syncing === false && status.lastRun?.startedBy === owner.subject.id,
    )

    expect(ended?.lastRun).toMatchObject({
      status: 'partial',
      error: expect.stringContaining('refund failed'),
    })
    expect(heldOut(streamRecordsOf(engine))).toEqual([])
  })

  test('a source added before anyone signed in is added, and asks to sign in', async () => {
    const { engine, site, connect } = await scraperEngine(membersConnector)
    await connect(new TestBrowserHost({ user: site.user }))

    const { result } = await engine.createSource(owner, {
      connector: 'invoices',
      name: 'Members',
      config: {},
    })
    const added = await until(
      () => statusOf(engine, result.id),
      (status) => status?.syncing === false && status.lastRun !== null,
    )
    expect(added?.state).toEqual({ kind: 'sign_in' })
    expect(await engine.signInSource(owner, result.id)).toEqual({ signedIn: true })
  })

  test('Done without signing in leaves the source asking to sign in again, and starts no sync', async () => {
    const { engine, connect } = await scraperEngine(membersConnector)
    await connect(new TestBrowserHost())
    await engine.sync(owner, 'invoices')

    const done = await engine.signInSource(owner, 'invoices')
    expect(done).toEqual({ signedIn: false, reason: expect.stringContaining('/login') })
    expect(await engine.syncHistory(owner, 'invoices', 10)).toHaveLength(1)
    expect((await statusOf(engine))?.state).toEqual({ kind: 'sign_in' })
  })

  test('a check by an element the signed-in page shows: missing, the sync asks to sign in; there, it syncs', async () => {
    const byElement = (origin: string) => {
      const members = membersConnector(origin)
      const signedIn = { page: `${origin}/members`, selector: 'ul#invoices' }
      return { ...members, browser: { ...members.browser, signedIn } }
    }
    const { engine, site, connect } = await scraperEngine(byElement)
    await connect(new TestBrowserHost({ user: site.user }))

    const signedOut = await engine.sync(owner, 'invoices')
    expect(signedOut).toMatchObject({ status: 'failed', error: expect.stringContaining('ul#invoices') })
    expect((await statusOf(engine))?.state).toEqual({ kind: 'sign_in' })
    expect(await engine.signInSource(owner, 'invoices')).toEqual({ signedIn: true })
    expect((await synced(engine))?.state.kind).not.toBe('sign_in')
    expect(await invoices(engine)).toHaveLength(3)
  })

  test('a CAPTCHA where a stream expected data stops the sync with "sign in again"', async () => {
    const { engine, site, connect } = await scraperEngine(membersConnector)
    await connect(new TestBrowserHost({ user: site.user }))
    await engine.signInSource(owner, 'invoices')
    await synced(engine)

    site.challenge()
    const challenged = await engine.sync(owner, 'invoices')
    expect(challenged).toMatchObject({ status: 'failed', error: expect.stringContaining('Sign in again') })
    expect((await statusOf(engine))?.state).toEqual({ kind: 'sign_in' })
  })

  test('deleting a source deletes its session, though the host connects only after', async () => {
    const { engine, site, connect } = await scraperEngine(membersConnector)
    const host = new TestBrowserHost({ user: site.user })
    const socket = await connect(host)
    await engine.signInSource(owner, 'invoices')
    await synced(engine)
    socket.close()
    await until(
      () => engine.browserHosts.connected,
      (connected) => !connected,
    )

    await engine.deleteSource(owner, 'invoices', { readers: [] })
    await connect(host)
    await workspaceOf(engine).saveSource({
      id: 'invoices',
      name: 'Invoices',
      connector: 'invoices',
      config: {},
    })
    expect(await engine.sync(owner, 'invoices')).toMatchObject({
      status: 'failed',
      error: expect.stringContaining('Sign in again'),
    })
  })
})
