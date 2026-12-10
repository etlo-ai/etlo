import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, test } from 'bun:test'
import { statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getMigrations } from 'better-auth/db/migration'
import { loggerFor } from '../shared/log.ts'
import {
  cleanup,
  onCleanup,
  openTestAccounts,
  openTestEngine,
  serveTestWorkspaces,
} from '../testing/harness.ts'
import {
  LAUNCH,
  OWNER,
  type Served,
  bearer,
  errorOf,
  invitedUser,
  members,
  servedEngine,
  setUp,
} from './accounts-fixtures.ts'
import { authOptions } from './better-auth.ts'
import { migrateAuthDatabase } from './migrations.ts'

afterEach(cleanup)

describe('GET /api/version', () => {
  test('needs no credential and says how to sign in', async () => {
    const served = await servedEngine()
    const response = await served.get('/api/version')
    expect(response.status).toBe(200)
    const body = (await response.json()) as {
      version: string
      auth: string
      setup: boolean
      secureCookies: boolean
    }
    expect(body.version).toMatch(/^\d+\.\d+\.\d+/)
    expect(body.auth).toBe('session')
    expect(body.setup).toBe(true)
    expect(body.secureCookies).toBe(false)
    expect((await served.get('/w/sales/api/version')).status).toBe(200)
    expect((await served.get('/api/overview')).status).toBe(401)
  })

  test('reports Secure cookies unless they were turned off', async () => {
    const served = await servedEngine(await openTestAccounts({ secureCookies: true }))
    const body = (await served.get('/api/version').then((r) => r.json())) as { secureCookies: boolean }
    expect(body.secureCookies).toBe(true)
  })

  test('without accounts it reports the token mode', async () => {
    const engine = await openTestEngine()
    const server = serveTestWorkspaces({ engines: new Map([['local', engine]]), defaultId: 'local' })
    const response = await fetch(`http://127.0.0.1:${server.port}/api/version`)
    expect(await response.json()).toMatchObject({ auth: 'token', setup: false, secureCookies: true })
    expect((await fetch(`http://127.0.0.1:${server.port}/auth/get-session`)).status).toBe(404)
    const list = await fetch(`http://127.0.0.1:${server.port}/api/members`, { headers: LAUNCH })
    expect(list.status).toBe(404)
  })
})

describe('setup', () => {
  test('the launch token creates the owner once; afterwards setup is closed', async () => {
    const served = await servedEngine()
    expect(served.accounts.setupToken).toBeDefined()
    const token = await setUp(served)
    expect(served.accounts.setupToken).toBeUndefined()

    const me = await served.get('/api/me', bearer(token))
    expect(await me.json()).toEqual({
      subject: { id: expect.any(String), name: 'Ada', email: 'ada@example.com' },
      role: 'owner',
      workspace: { id: 'sales', name: expect.any(String) },
    })
    expect((await served.get('/api/version').then((r) => r.json())) as object).toMatchObject({ setup: false })

    const again = await served.post('/api/setup', { ...OWNER, email: 'eve@example.com' }, LAUNCH)
    expect(again.status).toBe(409)
    expect(await errorOf(again)).toContain('already set up')
  })

  test('two concurrent setups: one owner, the other refused', async () => {
    const served = await servedEngine()
    const [a, b] = await Promise.all([
      served.post('/api/setup', OWNER, LAUNCH),
      served.post('/api/setup', { ...OWNER, email: 'eve@example.com' }, LAUNCH),
    ])
    expect([a.status, b.status].sort((x, y) => x - y)).toEqual([200, 409])
    const list = await members(served)
    expect(list.members.map((member) => member.role)).toEqual(['owner'])
  })

  test('the one-time setup token works for a headless host, nothing else does', async () => {
    const served = await servedEngine()
    const refused = await served.post('/api/setup', OWNER, bearer('not-it'))
    expect(refused.status).toBe(401)
    expect(await errorOf(refused)).toContain('setup token')
    expect((await served.post('/api/setup', OWNER)).status).toBe(401)

    const accepted = await served.post('/api/setup', OWNER, bearer(served.accounts.setupToken!))
    expect(accepted.status).toBe(200)
    expect(accepted.headers.getSetCookie().join()).toContain('session_token=')
  })

  test('a bad body is 400 and Better Auth refusals keep their status', async () => {
    const served = await servedEngine()
    const missing = await served.post('/api/setup', { email: 'x@example.com' }, LAUNCH)
    expect(missing.status).toBe(400)
    const weak = await served.post('/api/setup', { ...OWNER, password: 'short' }, LAUNCH)
    expect(weak.status).toBe(400)
    expect((await errorOf(weak)).toLowerCase()).toContain('password')
    expect(await served.accounts.needsSetup()).toBe(true)
  })
})

describe('GET /api/me', () => {
  test('names the desktop workspace "Workspace", any other after its folder', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'etlo-local-'))
    onCleanup(() => rm(dir, { recursive: true, force: true }))
    const local = await openTestEngine({ root: join(dir, 'workspace') })
    const sales = await openTestEngine({ root: join(dir, 'sales-team') })
    const server = serveTestWorkspaces({
      engines: new Map([
        ['local', local],
        ['sales', sales],
      ]),
      defaultId: 'local',
    })
    const base = `http://127.0.0.1:${server.port}`
    const me = (path: string) => fetch(`${base}${path}`, { headers: LAUNCH }).then((r) => r.json())
    expect(await me('/api/me')).toMatchObject({ workspace: { id: 'local', name: 'Workspace' } })
    expect(await me('/w/sales/api/me')).toMatchObject({ workspace: { id: 'sales', name: 'sales-team' } })
  })
})

describe('the accounts file', () => {
  test('is readable by its owner only, like the secrets key, and an older laxer file is tightened', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'etlo-auth-mode-'))
    onCleanup(() => rm(dir, { recursive: true, force: true }))
    const fresh = join(dir, 'fresh.sqlite')
    await openTestAccounts({ path: fresh })
    expect(statSync(fresh).mode & 0o777).toBe(0o600)

    const older = join(dir, 'older.sqlite')
    await writeFile(older, '', { mode: 0o644 })
    await openTestAccounts({ path: older })
    expect(statSync(older).mode & 0o777).toBe(0o600)
  })
})

describe('the same-site rule', () => {
  test('a cookie counts on same-site requests only; a bearer token counts anywhere', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const bob = await invitedUser(served, ownerToken, 'bob@example.com', 'member')
    const status = (headers: Record<string, string>) => served.get('/api/me', headers).then((r) => r.status)

    expect(await status({ cookie: bob.cookie, 'sec-fetch-site': 'same-origin' })).toBe(200)
    expect(await status({ cookie: bob.cookie, 'sec-fetch-site': 'none' })).toBe(200)
    expect(await status({ cookie: bob.cookie, 'sec-fetch-site': 'cross-site' })).toBe(401)
    expect(await status({ cookie: bob.cookie, 'sec-fetch-site': 'same-site' })).toBe(401)
    expect(await status({ cookie: bob.cookie, origin: served.base })).toBe(200)
    expect(await status({ cookie: bob.cookie, origin: 'https://evil.example' })).toBe(401)
    expect(await status({ cookie: bob.cookie })).toBe(401)
    expect(await status({ cookie: bob.cookie, 'x-requested-with': 'fetch' })).toBe(200)
    const invite = await served.post(
      '/api/invitations',
      { email: 'eve@example.com', role: 'viewer' },
      {
        cookie: bob.cookie,
      },
    )
    expect(invite.status).toBe(401)
    const headed = await served.post(
      '/api/invitations',
      { email: 'eve@example.com', role: 'viewer' },
      {
        cookie: bob.cookie,
        'x-requested-with': 'fetch',
      },
    )
    expect(headed.status).toBe(403)
    expect(await status(bearer(bob.token))).toBe(200)
    expect(await status({ ...bearer(bob.token), cookie: bob.cookie, 'sec-fetch-site': 'cross-site' })).toBe(
      200,
    )
  })

  test('--origin names count as the engine itself', async () => {
    const accounts = await openTestAccounts({ origins: ['https://mini.tailnet.ts.net/'] })
    const request = new Request('http://127.0.0.1:4317/api/me')
    expect(accounts.trusts('https://mini.tailnet.ts.net', request)).toBe(true)
    expect(accounts.trusts('http://127.0.0.1:4317', request)).toBe(true)
    expect(accounts.trusts('http://localhost:4317', request)).toBe(true)
    expect(accounts.trusts('http://localhost:4318', request)).toBe(false)
    expect(accounts.trusts('https://evil.example', request)).toBe(false)
    await expect(openTestAccounts({ origins: ['mini.local'] })).rejects.toThrow('--origin mini.local')
  })
})

describe('sessions', () => {
  test('sign-out ends the session', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    expect((await served.get('/api/me', bearer(ownerToken))).status).toBe(200)
    const out = await served.post('/auth/sign-out', {}, bearer(ownerToken))
    expect(out.status).toBe(200)
    expect((await served.get('/api/me', bearer(ownerToken))).status).toBe(401)
  })

  test('the launch token still stands for the owner, a stranger for nobody', async () => {
    const served = await servedEngine()
    await setUp(served)
    const me = await served.get('/api/me', LAUNCH)
    expect(await me.json()).toMatchObject({ role: 'owner', subject: { id: 'test-owner' } })
    expect((await served.get('/api/me', bearer('nope'))).status).toBe(401)
    expect((await served.get('/api/me')).status).toBe(401)
  })

  test('signing in again yields a new session for the same member', async () => {
    const served = await servedEngine()
    await setUp(served)
    const signedIn = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: OWNER.password,
    })
    expect(signedIn.status).toBe(200)
    const token = signedIn.headers.get('set-auth-token')!
    const me = await served.get('/api/me', bearer(token))
    expect(await me.json()).toMatchObject({ role: 'owner', subject: { name: 'Ada' } })
  })

  test('revoke-other-sessions ends every other session while keeping the caller signed in', async () => {
    const served = await servedEngine()
    const first = await setUp(served)
    const secondResponse = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: OWNER.password,
    })
    expect(secondResponse.status).toBe(200)
    const second = secondResponse.headers.get('set-auth-token')!

    const revoked = await served.post('/auth/revoke-other-sessions', {}, bearer(second))
    expect(revoked.status).toBe(200)
    expect(await revoked.json()).toEqual({ status: true })
    expect((await served.get('/api/me', bearer(second))).status).toBe(200)
    expect((await served.get('/api/me', bearer(first))).status).toBe(401)
  })

  test('/api/account manages the owner account from the desktop host launch token without affecting other members', async () => {
    const served = await servedEngine()
    const remoteOwner = await setUp(served)

    const profile = await served.get('/api/account', LAUNCH)
    expect(profile.status).toBe(200)
    expect(await profile.json()).toEqual({
      id: expect.any(String),
      name: OWNER.name,
      email: OWNER.email,
      role: 'owner',
      hasSession: false,
    })

    const renamed = await served.put('/api/account/profile', { name: 'Ada Lovelace' }, LAUNCH)
    expect(renamed.status).toBe(200)
    expect(await renamed.json()).toMatchObject({
      name: 'Ada Lovelace',
      email: OWNER.email,
      hasSession: false,
    })

    const wrongPw = await served.post(
      '/api/account/password',
      { currentPassword: 'wrong-password-123', newPassword: 'new-password-456' },
      LAUNCH,
    )
    expect(wrongPw.status).toBe(400)
    const wrongText = await wrongPw.text()
    expect(wrongText).not.toContain('wrong-password-123')
    expect(wrongText).not.toContain('new-password-456')

    const changed = await served.post(
      '/api/account/password',
      { currentPassword: OWNER.password, newPassword: 'new-owner-password', revokeOtherSessions: true },
      LAUNCH,
    )
    expect(changed.status).toBe(200)
    expect((await served.get('/api/me', bearer(remoteOwner))).status).toBe(401)

    const signedIn = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: 'new-owner-password',
    })
    expect(signedIn.status).toBe(200)
    const freshRemote = signedIn.headers.get('set-auth-token')!
    expect((await served.get('/api/me', bearer(freshRemote))).status).toBe(200)

    const revoked = await served.post('/api/account/revoke-sessions', {}, LAUNCH)
    expect(revoked.status).toBe(200)
    expect((await served.get('/api/me', bearer(freshRemote))).status).toBe(401)
    expect((await served.get('/api/account', LAUNCH)).status).toBe(200)
  })

  test('/api/account for a signed-in member session reads, renames, changes password, and revokes only own other sessions', async () => {
    const served = await servedEngine()
    const first = await setUp(served)
    const secondRes = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: OWNER.password,
    })
    const second = secondRes.headers.get('set-auth-token')!

    const profile = await served.get('/api/account', bearer(second))
    expect(profile.status).toBe(200)
    expect(await profile.json()).toMatchObject({
      name: OWNER.name,
      email: OWNER.email,
      role: 'owner',
      hasSession: true,
    })

    const revoked = await served.post('/api/account/revoke-sessions', {}, bearer(second))
    expect(revoked.status).toBe(200)
    expect((await served.get('/api/me', bearer(second))).status).toBe(200)
    expect((await served.get('/api/me', bearer(first))).status).toBe(401)

    const changed = await served.post(
      '/api/account/password',
      { currentPassword: OWNER.password, newPassword: 'rotated-password-99', revokeOtherSessions: true },
      bearer(second),
    )
    expect(changed.status).toBe(200)
    const rotated = changed.headers.get('set-auth-token')
    expect(rotated).toBeTruthy()
    expect((await served.get('/api/me', bearer(rotated!))).status).toBe(200)
  })

  test("with Better Auth's own password hashing, the right password signs in and a wrong one doesn't", async () => {
    const served = await servedEngine(await openTestAccounts({ passwordHashing: undefined }))
    await setUp(served)
    const wrong = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: 'not the password',
    })
    expect(wrong.status).toBe(401)
    const right = await served.post('/auth/sign-in/email', { email: OWNER.email, password: OWNER.password })
    expect(right.status).toBe(200)
  })
})

describe('rate limiting', () => {
  const signIn = (served: Served, headers: Record<string, string> = {}) =>
    served.post('/auth/sign-in/email', { email: OWNER.email, password: OWNER.password }, headers)

  // better-auth: sign-in allows 3 requests per 10 s per client address; the 4th is 429.
  async function exhaust(served: Served, headers: Record<string, string> = {}) {
    const statuses: number[] = []
    for (let n = 0; n < 4; n++) statuses.push((await signIn(served, headers)).status)
    return statuses
  }

  test('counts per client behind a trusted proxy, and ignores forwarding headers otherwise', async () => {
    const trusting = await servedEngine(await openTestAccounts({ rateLimit: true }), {
      trustedProxies: ['127.0.0.1'],
    })
    await setUp(trusting)
    expect(await exhaust(trusting, { 'x-forwarded-for': '203.0.113.1' })).toEqual([200, 200, 200, 429])
    expect(await exhaust(trusting, { 'x-forwarded-for': '203.0.113.2, 127.0.0.1' })).toEqual([
      200, 200, 200, 429,
    ])

    const plain = await servedEngine(await openTestAccounts({ rateLimit: true }))
    await setUp(plain)
    const spoofed: Record<string, string>[] = [
      { 'x-forwarded-for': '203.0.113.1' },
      { 'x-forwarded-for': '203.0.113.2' },
      { 'x-client-ip': '203.0.113.3' },
      { 'x-client-ip': '203.0.113.4' },
    ]
    const statuses: number[] = []
    for (const headers of spoofed) statuses.push((await signIn(plain, headers)).status)
    expect(statuses).toEqual([200, 200, 200, 429])
  })
})

describe('migrations', () => {
  test('apply once and record their names', () => {
    const db = new Database(':memory:')
    expect(migrateAuthDatabase(db)).toEqual(['0001-better-auth-1.7.12'])
    expect(migrateAuthDatabase(db)).toEqual([])
    const tables = db
      .query<{ name: string }, []>("select name from sqlite_master where type = 'table' order by name")
      .all()
      .map((row) => row.name)
    expect(tables).toEqual(
      expect.arrayContaining([
        'auth_migrations',
        'user',
        'session',
        'account',
        'organization',
        'member',
        'invitation',
      ]),
    )
    db.close()
  })

  test('the checked-in files match the installed better-auth: its planner has nothing to add', async () => {
    const database = new Database(':memory:')
    migrateAuthDatabase(database)
    const options = authOptions({
      path: ':memory:',
      secret: 'schema-only',
      database,
      origins: [],
      adapter: () => Promise.reject(new Error('no hooks run here')),
      log: loggerFor(() => {}),
    })
    const plan = await getMigrations(options)
    expect(plan.toBeCreated).toEqual([])
    expect(plan.toBeAdded).toEqual([])
    expect(plan.toBeAddedIndexes).toEqual([])
    database.close()
  })

  test('a reopened auth database keeps its owner and applies nothing', async () => {
    const first = await servedEngine()
    await setUp(first)
    const path = first.accounts['db'].filename
    await first.accounts.close()

    const reopened = await openTestAccounts({ path })
    expect(await reopened.needsSetup()).toBe(false)
    expect(reopened.setupToken).toBeUndefined()
    const served = await servedEngine(reopened)
    const signedIn = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: OWNER.password,
    })
    expect(signedIn.status).toBe(200)
  })
})

describe('fast session verification', () => {
  test('refuses forged cookie signatures and reflects revocation immediately with zero staleness', async () => {
    const served = await servedEngine()
    await setUp(served)
    const signedIn = await served.post('/auth/sign-in/email', {
      email: OWNER.email,
      password: OWNER.password,
    })
    expect(signedIn.status).toBe(200)
    const cookie = signedIn.headers.get('set-cookie')?.split(';')[0] ?? ''
    expect(cookie).toContain('better-auth.session_token=')

    const validReq = new Request('http://localhost/api/overview', { headers: { cookie } })
    const ok = await served.accounts.authenticator.authenticate(validReq, 'activity')
    expect(ok?.role).toBe('owner')

    const eq = cookie.indexOf('=')
    const raw = decodeURIComponent(cookie.slice(eq + 1))
    const dot = raw.lastIndexOf('.')
    const sig = raw.slice(dot + 1)
    const tamperedSig = `${sig.startsWith('A') ? 'B' : 'A'}${sig.slice(1)}`
    const forgedCookie = `${cookie.slice(0, eq + 1)}${encodeURIComponent(`${raw.slice(0, dot)}.${tamperedSig}`)}`
    const forgedReq = new Request('http://localhost/api/overview', { headers: { cookie: forgedCookie } })
    expect(await served.accounts.authenticator.authenticate(forgedReq, 'activity')).toBeNull()

    served.accounts['db'].query('delete from "session"').run()
    expect(await served.accounts.authenticator.authenticate(validReq, 'activity')).toBeNull()
  })
})
