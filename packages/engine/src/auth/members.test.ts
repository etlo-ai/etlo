import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup } from '../testing/harness.ts'
import {
  LAUNCH,
  PASSWORD,
  bearer,
  errorOf,
  invite,
  invitedUser,
  members,
  servedEngine,
  setUp,
} from './accounts-fixtures.ts'

afterEach(cleanup)

describe('the member routes', () => {
  async function team() {
    const served = await servedEngine()
    const ownerToken = await setUp(served)
    const admin = await invitedUser(served, ownerToken, 'admin@example.com', 'admin')
    const member = await invitedUser(served, ownerToken, 'member@example.com', 'member')
    const viewer = await invitedUser(served, ownerToken, 'viewer@example.com', 'viewer')
    return {
      served,
      owner: bearer(ownerToken),
      admin: bearer(admin.token),
      member: bearer(member.token),
      viewer: bearer(viewer.token),
    }
  }

  test('a viewer or member sees no list and manages nothing; an admin and the launch token do', async () => {
    const { served, admin, member, viewer } = await team()
    for (const headers of [viewer, member]) {
      expect((await served.get('/api/members', headers)).status).toBe(403)
      const invited = await served.post(
        '/api/invitations',
        { email: 'x@example.com', role: 'viewer' },
        headers,
      )
      expect(invited.status).toBe(403)
    }
    const list = await members(served, admin)
    expect(list.members.map((row) => row.role)).toEqual(['owner', 'admin', 'member', 'viewer'])
    expect(list.members[0]).toMatchObject({
      name: 'Ada',
      email: 'ada@example.com',
      userId: expect.any(String),
    })
    expect((await members(served, LAUNCH)).members).toHaveLength(4)
  })

  test('an admin invites, changes roles and removes members, but never touches owners', async () => {
    const { served, admin } = await team()
    const list = await members(served)
    const id = await invite(served, admin, 'new@example.com', 'member')
    expect((await served.del(`/api/invitations/${id}`, admin)).status).toBe(200)

    const promoted = await served.put(
      `/api/members/${list.idOf('viewer@example.com')}/role`,
      { role: 'member' },
      admin,
    )
    expect(promoted.status).toBe(200)
    expect((await members(served)).members.find((row) => row.email === 'viewer@example.com')?.role).toBe(
      'member',
    )
    expect((await served.del(`/api/members/${list.idOf('member@example.com')}`, admin)).status).toBe(200)
    expect((await members(served)).members.map((row) => row.email)).not.toContain('member@example.com')

    const asOwner = await served.post('/api/invitations', { email: 'x@example.com', role: 'owner' }, admin)
    expect(asOwner.status).toBe(403)
    const toOwner = await served.put(
      `/api/members/${list.idOf('viewer@example.com')}/role`,
      { role: 'owner' },
      admin,
    )
    expect(toOwner.status).toBe(403)
    const demote = await served.put(
      `/api/members/${list.idOf('ada@example.com')}/role`,
      { role: 'admin' },
      admin,
    )
    expect(demote.status).toBe(403)
    expect((await served.del(`/api/members/${list.idOf('ada@example.com')}`, admin)).status).toBe(403)
    const self = await served.put(
      `/api/members/${list.idOf('admin@example.com')}/role`,
      { role: 'owner' },
      admin,
    )
    expect(self.status).toBe(400)
    expect(await errorOf(self)).toContain('own role')
    expect((await served.del(`/api/members/${list.idOf('admin@example.com')}`, admin)).status).toBe(400)
  })

  test('an owner hands out and takes back the owner role; the last owner stays', async () => {
    const { served, owner, admin } = await team()
    const list = await members(served)
    const adminId = list.idOf('admin@example.com')
    const adaId = list.idOf('ada@example.com')
    const lastOwner = await served.put(`/api/members/${adaId}/role`, { role: 'admin' }, LAUNCH)
    expect(lastOwner.status).toBe(400)
    expect(await errorOf(lastOwner)).toContain('only owner')
    expect((await served.del(`/api/members/${adaId}`, LAUNCH)).status).toBe(400)
    const ownSelf = await served.put(`/api/members/${adaId}/role`, { role: 'admin' }, owner)
    expect(await errorOf(ownSelf)).toContain('own role')

    expect((await served.put(`/api/members/${adminId}/role`, { role: 'owner' }, owner)).status).toBe(200)
    expect((await served.put(`/api/members/${adaId}/role`, { role: 'admin' }, admin)).status).toBe(200)
    expect((await members(served)).members.map((row) => `${row.email}=${row.role}`).sort()).toEqual([
      'ada@example.com=admin',
      'admin@example.com=owner',
      'member@example.com=member',
      'viewer@example.com=viewer',
    ])
    expect((await served.del(`/api/members/${adminId}`, owner)).status).toBe(403)
    expect((await served.del(`/api/members/${adminId}`, LAUNCH)).status).toBe(400)
    expect((await served.put(`/api/members/${adaId}/role`, { role: 'owner' }, LAUNCH)).status).toBe(200)
    expect((await served.del(`/api/members/${adminId}`, LAUNCH)).status).toBe(200)
  })

  test('a removed member keeps a session but is nobody: 403, not 401', async () => {
    const { served, admin, member } = await team()
    const list = await members(served)
    expect((await served.get('/api/me', member)).status).toBe(200)
    expect((await served.del(`/api/members/${list.idOf('member@example.com')}`, admin)).status).toBe(200)

    const me = await served.get('/api/me', member)
    expect(me.status).toBe(403)
    expect(await errorOf(me)).toContain('not a member')
    expect((await served.get('/api/overview', member)).status).toBe(403)
    const signedIn = await served.post('/auth/sign-in/email', {
      email: 'member@example.com',
      password: PASSWORD,
    })
    expect(signedIn.status).toBe(200)
    expect((await served.get('/api/me', bearer(signedIn.headers.get('set-auth-token')!))).status).toBe(403)
    expect((await served.get('/api/me')).status).toBe(401)
    expect((await served.get('/api/version', member)).status).toBe(200)
  })

  test('a bad role or an unknown member is 400', async () => {
    const { served } = await team()
    const list = await members(served)
    const role = await served.put(
      `/api/members/${list.idOf('viewer@example.com')}/role`,
      { role: 'god' },
      LAUNCH,
    )
    expect(role.status).toBe(400)
    expect(await errorOf(role)).toContain('role')
    expect((await served.put('/api/members/nobody/role', { role: 'member' }, LAUNCH)).status).toBe(400)
    expect((await served.del('/api/members/nobody', LAUNCH)).status).toBe(400)
  })
})
