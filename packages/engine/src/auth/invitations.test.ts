import { Database } from 'bun:sqlite'
import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, onCleanup, openTestAccounts } from '../testing/harness.ts'
import {
  LAUNCH,
  PASSWORD,
  type Served,
  bearer,
  errorOf,
  invite,
  invitedUser,
  members,
  servedEngine,
  setUp,
  signUp,
} from './accounts-fixtures.ts'

afterEach(cleanup)

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
const BETTER_AUTH_SESSION_REFRESHES_AFTER_MS = DAY_MS
const BETTER_AUTH_SESSION_EXPIRES_AFTER_MS = 7 * DAY_MS

describe('sign-up and invitations', () => {
  test('sign-up without an invitation is refused with a hint', async () => {
    const served = await servedEngine()
    await setUp(served)
    const response = await signUp(served, 'eve@example.com')
    expect(response.status).toBe(403)
    expect(await errorOf(response)).toContain('invitation link')
  })

  test('the right email with the right invitation joins in the invited role, once', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const id = await invite(served, bearer(ownerToken), 'Bob@example.com', 'viewer')
    expect((await members(served)).invitations).toEqual([
      expect.objectContaining({ id, email: 'bob@example.com', role: 'viewer' }),
    ])

    const signedUp = await signUp(served, 'bob@example.com', id)
    expect(signedUp.status).toBe(200)
    const token = signedUp.headers.get('set-auth-token')!
    const me = await served.get('/api/me', bearer(token))
    expect(await me.json()).toMatchObject({ subject: { name: 'bob' }, role: 'viewer' })

    const list = await members(served)
    expect(list.members.map((member) => `${member.email}=${member.role}`).sort()).toEqual([
      'ada@example.com=owner',
      'bob@example.com=viewer',
    ])
    expect(list.invitations).toEqual([])
    expect((await signUp(served, 'bob2@example.com', id)).status).toBe(403)
  })

  test('the right email without the id, or with a wrong one, is refused', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const id = await invite(served, bearer(ownerToken), 'bob@example.com', 'member')
    expect((await signUp(served, 'bob@example.com')).status).toBe(403)
    expect((await signUp(served, 'bob@example.com', 'not-an-invitation')).status).toBe(403)
    expect((await members(served)).invitations.map((invitation) => invitation.id)).toEqual([id])
    expect((await signUp(served, 'bob@example.com', id)).status).toBe(200)
  })

  test('a valid id with another email is refused', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const id = await invite(served, bearer(ownerToken), 'bob@example.com', 'member')
    const response = await signUp(served, 'eve@example.com', id)
    expect(response.status).toBe(403)
    expect(await errorOf(response)).toContain('address it was sent to')
    expect((await members(served)).members).toHaveLength(1)
  })

  test('an invitation can be cancelled, and one address has one open invitation', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const id = await invite(served, bearer(ownerToken), 'bob@example.com', 'member')
    const twice = await served.post('/api/invitations', { email: 'bob@example.com', role: 'member' }, LAUNCH)
    expect(twice.status).toBe(400)
    expect(await errorOf(twice)).toContain('already has an open invitation')

    expect((await served.del(`/api/invitations/${id}`, LAUNCH)).status).toBe(200)
    expect((await members(served)).invitations).toEqual([])
    expect((await signUp(served, 'bob@example.com', id)).status).toBe(403)
    expect((await served.del(`/api/invitations/${id}`, LAUNCH)).status).toBe(400)
    const again = await invite(served, LAUNCH, 'bob@example.com', 'member')
    expect((await signUp(served, 'bob@example.com', again)).status).toBe(200)
    const asMember = await served.post(
      '/api/invitations',
      { email: 'bob@example.com', role: 'admin' },
      LAUNCH,
    )
    expect(await errorOf(asMember)).toContain('already a member')
  })

  test("the plugin's organization endpoints are unreachable for everyone", async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    for (const headers of [LAUNCH, bearer(ownerToken), {}]) {
      const list = await served.get('/auth/organization/list-members', headers)
      expect(list.status).toBe(404)
      expect(await errorOf(list)).toContain('/api/members')
      const invited = await served.post(
        '/auth/organization/invite-member',
        { email: 'x@example.com', role: 'owner' },
        headers,
      )
      expect(invited.status).toBe(404)
      expect(
        (await served.post('/auth/organization/create', { name: 'Evil', slug: 'evil' }, headers)).status,
      ).toBe(404)
    }
    expect((await served.get('/auth/get-session', bearer(ownerToken))).status).toBe(200)
  })
})

describe('coming back after removal', () => {
  async function signIn(served: Served, email: string) {
    const response = await served.post('/auth/sign-in/email', { email, password: PASSWORD })
    expect(response.status).toBe(200)
    const token = response.headers.get('set-auth-token')
    expect(token).toBeTruthy()
    return bearer(token!)
  }

  async function removedBob() {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const bob = await invitedUser(served, ownerToken, 'bob@example.com', 'viewer')
    const list = await members(served)
    expect((await served.del(`/api/members/${list.idOf('bob@example.com')}`, LAUNCH)).status).toBe(200)
    return { served, owner: bearer(ownerToken), oldSession: bearer(bob.token) }
  }

  test('a removed member invited again signs in and accepts, in the new role', async () => {
    const { served, owner } = await removedBob()
    const id = await invite(served, owner, 'bob@example.com', 'admin')

    const signedUp = await signUp(served, 'bob@example.com', id)
    expect(signedUp.status).toBe(422)
    expect(await errorOf(signedUp)).toContain('sign in with it instead')
    expect((await members(served)).invitations.map((invitation) => invitation.id)).toEqual([id])

    const session = await signIn(served, 'bob@example.com')
    expect((await served.get('/api/me', session)).status).toBe(403)

    const accepted = await served.post(`/api/invitations/${id}/accept`, {}, session)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ role: 'admin' })
    expect(await served.get('/api/me', session).then((r) => r.json())).toMatchObject({ role: 'admin' })
    const list = await members(served)
    expect(list.members.map((member) => `${member.email}=${member.role}`).sort()).toEqual([
      'ada@example.com=owner',
      'bob@example.com=admin',
    ])
    expect(list.invitations).toEqual([])
  })

  test("a member accepting someone else's invitation keeps their role and leaves it pending", async () => {
    const { served, owner } = await removedBob()
    const carolInvitation = await invite(served, owner, 'carol@example.com', 'owner')
    const accepted = await served.post(`/api/invitations/${carolInvitation}/accept`, {}, owner)
    expect(accepted.status).toBe(200)
    expect(await accepted.json()).toEqual({ role: 'owner' })
    const viewerInvitation = await invite(served, owner, 'dave@example.com', 'viewer')
    expect((await served.post(`/api/invitations/${viewerInvitation}/accept`, {}, owner)).status).toBe(200)
    expect(await served.get('/api/me', owner).then((r) => r.json())).toMatchObject({ role: 'owner' })
    expect((await members(served)).invitations.map((invitation) => invitation.id).sort()).toEqual(
      [carolInvitation, viewerInvitation].sort(),
    )
  })

  test('an expired invitation is refused at accept, like a used one', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'etlo-auth-expired-'))
    onCleanup(() => rm(dir, { recursive: true, force: true }))
    const path = join(dir, 'auth.sqlite')
    const served = await servedEngine(await openTestAccounts({ path }))
    const ownerToken = await setUp(served)
    await invitedUser(served, ownerToken, 'bob@example.com', 'viewer')
    const list = await members(served)
    expect((await served.del(`/api/members/${list.idOf('bob@example.com')}`, LAUNCH)).status).toBe(200)
    const id = await invite(served, LAUNCH, 'bob@example.com', 'admin')
    const db = new Database(path, { strict: true })
    db.run('update invitation set expiresAt = ? where id = ?', [
      new Date(Date.now() - 60_000).toISOString(),
      id,
    ])
    db.close()

    const session = await served.post('/auth/sign-in/email', { email: 'bob@example.com', password: PASSWORD })
    const token = session.headers.get('set-auth-token')
    expect(token).toBeTruthy()
    const accepted = await served.post(`/api/invitations/${id}/accept`, {}, bearer(token!))
    expect(accepted.status).toBe(403)
    expect(await errorOf(accepted)).toContain('ask an admin for a new invitation')
    expect((await served.get('/api/me', bearer(token!))).status).toBe(403)
  })

  test('accepting again, or with a used link, changes nothing for a member', async () => {
    const { served, owner } = await removedBob()
    const id = await invite(served, owner, 'bob@example.com', 'member')
    const session = await signIn(served, 'bob@example.com')
    const accept = () => served.post(`/api/invitations/${id}/accept`, {}, session)
    const [first, second] = await Promise.all([accept(), accept()])
    expect(first.status).toBe(200)
    expect(second.status).toBe(200)
    expect(await accept().then((r) => r.json())).toEqual({ role: 'member' })
    const bobs = (await members(served)).members.filter((member) => member.email === 'bob@example.com')
    expect(bobs).toHaveLength(1)
  })

  test("the session a removed member kept answers 403 until they are back, then it's theirs again", async () => {
    const { served, owner, oldSession } = await removedBob()
    expect((await served.get('/api/me', oldSession)).status).toBe(403)
    expect((await served.get('/api/overview', oldSession)).status).toBe(403)
    const id = await invite(served, owner, 'bob@example.com', 'member')
    expect((await served.post(`/api/invitations/${id}/accept`, {}, oldSession)).status).toBe(200)
    expect(await served.get('/api/me', oldSession).then((r) => r.json())).toMatchObject({ role: 'member' })
  })

  test('an event stream opened before the removal ends with it; the others keep going', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const bob = await invitedUser(served, ownerToken, 'bob@example.com', 'viewer')
    const bobEvents = await served.get('/api/events', bearer(bob.token))
    const ownerEvents = await served.get('/api/events', bearer(ownerToken))
    expect(bobEvents.status).toBe(200)
    const bobReader = bobEvents.body!.pipeThrough(new TextDecoderStream()).getReader()
    const ownerReader = ownerEvents.body!.pipeThrough(new TextDecoderStream()).getReader()
    onCleanup(() => ownerReader.cancel())
    expect((await bobReader.read()).value).toContain('connected')
    expect((await ownerReader.read()).value).toContain('connected')

    const list = await members(served)
    expect((await served.del(`/api/members/${list.idOf('bob@example.com')}`, LAUNCH)).status).toBe(200)
    let heard = ''
    for (;;) {
      const { done, value } = await bobReader.read()
      if (done) break
      heard += value
    }
    expect(heard).toContain('members-changed')
    expect((await ownerReader.read()).value).toContain('members-changed')
    await invite(served, LAUNCH, 'carol@example.com', 'viewer')
    expect((await ownerReader.read()).value).toContain('members-changed')
  })

  test('an event stream whose session signs out ends on a ping; the others keep going', async () => {
    const served = await servedEngine(undefined, { pingEveryMs: 50 })
    const ownerToken = await setUp(served)
    const bob = await invitedUser(served, ownerToken, 'bob@example.com', 'viewer')
    const bobEvents = await served.get('/api/events', bearer(bob.token))
    const ownerEvents = await served.get('/api/events', bearer(ownerToken))
    const bobReader = bobEvents.body!.pipeThrough(new TextDecoderStream()).getReader()
    const ownerReader = ownerEvents.body!.pipeThrough(new TextDecoderStream()).getReader()
    onCleanup(() => ownerReader.cancel())
    expect((await bobReader.read()).value).toContain('connected')
    expect((await ownerReader.read()).value).toContain('connected')

    expect((await served.post('/auth/sign-out', {}, bearer(bob.token))).status).toBe(200)
    while (!(await bobReader.read()).done);
    let pings = 0
    while (pings < 3) {
      const { done, value } = await ownerReader.read()
      expect(done).toBe(false)
      pings += value!.split(': ping').length - 1
    }
  })

  test('an event stream left open does not keep its session alive: it ends when the session expires', async () => {
    const served = await servedEngine(undefined, { pingEveryMs: 20 })
    const ownerToken = await setUp(served)
    const signedUpAt = Date.now()
    onCleanup(() => setSystemTime())
    const reader = (await served.get('/api/events', bearer(ownerToken)))
      .body!.pipeThrough(new TextDecoderStream())
      .getReader()
    expect((await reader.read()).value).toContain('connected')

    setSystemTime(signedUpAt + 2 * BETTER_AUTH_SESSION_REFRESHES_AFTER_MS)
    let pings = 0
    while (pings < 3) pings += (await reader.read()).value!.split(': ping').length - 1
    setSystemTime(signedUpAt + BETTER_AUTH_SESSION_EXPIRES_AFTER_MS + HOUR_MS)
    while (!(await reader.read()).done);
  })

  test('invitation addresses are trimmed and lowercased like account emails; a non-address is refused', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const response = await served.post(
      '/api/invitations',
      { email: '  Bob@Example.com ', role: 'member' },
      bearer(ownerToken),
    )
    expect(response.status).toBe(201)
    const { id, email } = (await response.json()) as { id: string; email: string }
    expect(email).toBe('bob@example.com')
    expect((await signUp(served, 'Bob@example.com', id)).status).toBe(200)

    const bad = await served.post('/api/invitations', { email: 'bob', role: 'member' }, LAUNCH)
    expect(bad.status).toBe(400)
    expect(await errorOf(bad)).toContain('must be an email address')
  })
})

describe('member list events', () => {
  test('every change to the member list is announced, a join by invitation link included', async () => {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    let changes = 0
    const stop = served.accounts.members.onChange(() => changes++)

    const bob = await invitedUser(served, ownerToken, 'bob@example.com', 'member')
    expect(changes).toBe(2)
    const list = await members(served)
    await served.put(
      `/api/members/${list.idOf('bob@example.com')}/role`,
      { role: 'viewer' },
      bearer(ownerToken),
    )
    expect(changes).toBe(3)
    const carol = await invite(served, bearer(ownerToken), 'carol@example.com', 'viewer')
    await served.del(`/api/invitations/${carol}`, bearer(ownerToken))
    expect(changes).toBe(5)
    await served.del(`/api/members/${list.idOf('bob@example.com')}`, bearer(ownerToken))
    expect(changes).toBe(6)

    stop()
    await invite(served, bearer(ownerToken), 'dave@example.com', 'viewer')
    expect(changes).toBe(6)
    expect(bob.token).toBeTruthy()
  })
})
