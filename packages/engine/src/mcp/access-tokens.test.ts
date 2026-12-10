import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { bearer, invitedUser, LAUNCH, members, servedEngine, setUp } from '../auth/accounts-fixtures.ts'
import type { AccessTokenSummary, CreatedAccessToken } from '../db/meta/index.ts'
import { cleanup, openTestEngine, serveTestEngine, workspaceOf } from '../testing/harness.ts'
import { initializeStatus, mcpClient, RAW_TOKEN } from './mcp-fixtures.ts'

afterEach(cleanup)

async function created(response: Response) {
  if (response.status !== 201) {
    throw new Error(`Creating answered ${response.status}: ${await response.text()}`)
  }
  return (await response.json()) as CreatedAccessToken
}

describe('access tokens, over the HTTP API', () => {
  test('creating one shows a 256-bit etlo_mcp_ token once, with no-store, and keeps only its hash', async () => {
    const engine = await openTestEngine({ inMemory: false })
    const { url } = serveTestEngine(engine)
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }

    const response = await fetch(new URL('/api/access-tokens', url), {
      method: 'POST',
      headers,
      body: JSON.stringify({ name: 'Cursor' }),
    })
    expect(response.headers.get('cache-control')).toBe('no-store')
    const token = await created(response)
    expect(token.token).toMatch(RAW_TOKEN)
    expect(Buffer.from(token.token.slice('etlo_mcp_'.length), 'base64url')).toHaveLength(32)
    expect(token).toMatchObject({ name: 'Cursor', role: 'viewer', lastUsedAt: null })
    expect(token.creator.kind).toBe('local')
    expect(token.hint).toBe(`etlo_mcp_…${token.token.slice(-4)}`)

    const list = await fetch(new URL('/api/access-tokens', url), { headers })
    const { accessTokens } = (await list.json()) as { accessTokens: AccessTokenSummary[] }
    const { token: _shownOnce, ...summary } = token
    expect(accessTokens).toEqual([summary])

    const metadataPath = workspaceOf(engine).metadataPath
    const store = new Database(metadataPath, { readonly: true })
    const stored = store.query<{ token_hash: Uint8Array }, []>('select token_hash from access_tokens').all()
    store.close()
    const digest = createHash('sha256').update(token.token).digest()
    expect(stored.map((row) => Buffer.from(row.token_hash).equals(digest))).toEqual([true])
    const onDisk = await Promise.all(
      [metadataPath, `${metadataPath}-wal`].map((path) => readFile(path).catch(() => Buffer.alloc(0))),
    )
    expect(onDisk.some((bytes) => bytes.includes(token.token.slice('etlo_mcp_'.length)))).toBe(false)
  })

  test('revoking one takes it off the list, and revoking it again is a 404', async () => {
    const engine = await openTestEngine()
    const { url } = serveTestEngine(engine)
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }
    const post = () =>
      fetch(new URL('/api/access-tokens', url), {
        method: 'POST',
        headers,
        body: '{"name":"Claude Desktop"}',
      })
    const [kept, revoked] = [await created(await post()), await created(await post())]
    const revoke = () =>
      fetch(new URL(`/api/access-tokens/${revoked.id}`, url), { method: 'DELETE', headers })

    expect((await revoke()).status).toBe(200)
    const list = await fetch(new URL('/api/access-tokens', url), { headers })
    const { accessTokens } = (await list.json()) as { accessTokens: AccessTokenSummary[] }
    expect(accessTokens.map((token) => token.id)).toEqual([kept.id])
    expect((await revoke()).status).toBe(404)
  })

  test('a name is required', async () => {
    const engine = await openTestEngine()
    const { url } = serveTestEngine(engine)
    const headers = { authorization: 'Bearer t', 'content-type': 'application/json' }
    const response = await fetch(new URL('/api/access-tokens', url), {
      method: 'POST',
      headers,
      body: '{"name":" "}',
    })
    expect(response.status).toBe(400)
  })
})

describe('access tokens where accounts are on', () => {
  test('demoting a member leaves their token working, and removing them refuses it on the very next request', async () => {
    const served = await servedEngine()
    const ownerSession = await setUp(served)
    const alice = await invitedUser(served, ownerSession, 'alice@example.com', 'admin')
    const { token } = await created(
      await served.post('/api/access-tokens', { name: 'IDE' }, bearer(alice.token)),
    )
    const url = new URL('/mcp', served.server.url)
    const authorization = `Bearer ${token}`

    const before = await mcpClient(url, token)
    expect((await before.callTool({ name: 'sync_status', arguments: {} })).isError).toBeFalsy()
    const aliceId = (await members(served, bearer(ownerSession))).idOf('alice@example.com')
    const demoted = await served.put(`/api/members/${aliceId}/role`, { role: 'viewer' }, bearer(ownerSession))
    expect(demoted.status).toBe(200)
    expect(await initializeStatus(url.href, { authorization })).toBe(200)

    expect((await served.del(`/api/members/${aliceId}`, bearer(ownerSession))).status).toBe(200)
    expect(await initializeStatus(url.href, { authorization })).toBe(401)
  })

  test("a token the machine's owner made through the launch token keeps working with accounts on", async () => {
    const served = await servedEngine()
    await setUp(served)
    const mine = await created(await served.post('/api/access-tokens', { name: 'Desktop' }, LAUNCH))
    expect(mine.creator.kind).toBe('local')
    const url = new URL('/mcp', served.server.url)
    expect(await initializeStatus(url.href, { authorization: `Bearer ${mine.token}` })).toBe(200)
  })
})
