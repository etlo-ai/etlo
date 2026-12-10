import { afterEach, describe, expect, test } from 'bun:test'
import { bearer, invitedUser, members, type Served, servedEngine, setUp } from '../auth/accounts-fixtures.ts'
import type { AccessTokenSummary, CreatedAccessToken } from '../db/meta/index.ts'
import { initializeStatus } from '../mcp/mcp-fixtures.ts'
import { cleanup, openTestAccounts } from '../testing/harness.ts'

afterEach(cleanup)

async function created(served: Served, name: string, headers: Record<string, string>) {
  const response = await served.post('/api/access-tokens', { name }, headers)
  if (response.status !== 201) {
    throw new Error(`Creating answered ${response.status}: ${await response.text()}`)
  }
  return (await response.json()) as CreatedAccessToken
}

async function listedIds(served: Served, headers: Record<string, string>) {
  const response = await served.get('/api/access-tokens', headers)
  const { accessTokens } = (await response.json()) as { accessTokens: AccessTokenSummary[] }
  return accessTokens.map((token) => token.id).sort()
}

async function workspaceWithTwoViewers() {
  const served = await servedEngine()
  const ownerSession = await setUp(served)
  const adminUser = await invitedUser(served, ownerSession, 'admin@example.com', 'admin')
  const alice = await invitedUser(served, ownerSession, 'alice@example.com', 'viewer')
  const bob = await invitedUser(served, ownerSession, 'bob@example.com', 'viewer')
  const alices = await created(served, 'Alice', bearer(alice.token))
  const bobs = await created(served, 'Bob', bearer(bob.token))
  return { served, ownerSession, adminUser, alice, alices, bobs }
}

describe('the access token routes, where accounts are on', () => {
  test("refuse a viewer another member's token: their list holds only their own, and revoking another's is a 403", async () => {
    const { served, alice, alices, bobs } = await workspaceWithTwoViewers()

    expect(await listedIds(served, bearer(alice.token))).toEqual([alices.id])
    expect((await served.del(`/api/access-tokens/${bobs.id}`, bearer(alice.token))).status).toBe(403)
    expect(await listedIds(served, bearer(alice.token))).toEqual([alices.id])
    expect((await served.del(`/api/access-tokens/${alices.id}`, bearer(alice.token))).status).toBe(200)
  })

  test("let an admin and an owner see and revoke everyone's", async () => {
    const { served, ownerSession, adminUser, alices, bobs } = await workspaceWithTwoViewers()
    const everyone = [alices.id, bobs.id].sort()

    expect(await listedIds(served, bearer(adminUser.token))).toEqual(everyone)
    expect(await listedIds(served, bearer(ownerSession))).toEqual(everyone)
    expect((await served.del(`/api/access-tokens/${bobs.id}`, bearer(adminUser.token))).status).toBe(200)
    expect((await served.del(`/api/access-tokens/${alices.id}`, bearer(ownerSession))).status).toBe(200)
    expect(await listedIds(served, bearer(ownerSession))).toEqual([])
  })

  test("store a member's token as theirs even when they are removed between signing in and creating it, so it is refused", async () => {
    const accounts = await openTestAccounts()
    const served = await servedEngine(accounts)
    const ownerSession = await setUp(served)
    const alice = await invitedUser(served, ownerSession, 'alice@example.com', 'viewer')
    const aliceId = (await members(served, bearer(ownerSession))).idOf('alice@example.com')
    const { authenticator } = accounts
    const authenticate = authenticator.authenticate.bind(authenticator)
    let removeAlice = true
    authenticator.authenticate = async (request, use) => {
      const principal = await authenticate(request, use)
      if (removeAlice && principal?.subject.name === 'alice') {
        removeAlice = false
        await served.del(`/api/members/${aliceId}`, bearer(ownerSession))
      }
      return principal
    }

    const made = await created(served, 'IDE', bearer(alice.token))

    expect(made.creator.kind).toBe('member')
    const url = new URL('/mcp', served.server.url).href
    expect(await initializeStatus(url, { authorization: `Bearer ${made.token}` })).toBe(401)
  })
})
