import { describe, expect, test } from 'bun:test'
import { memoryBucket } from '@etlo/connector-sdk/testing/memory-bucket'
import worker, { type CommunityWorkerEnv, type RateLimiter } from './worker.ts'

const MAINTAINER_TOKEN = 'etlo_maintainer_secret_token'

function limiterOf(maxCalls: number): { limiter: RateLimiter; keys: string[] } {
  const counts = new Map<string, number>()
  const keys: string[] = []
  return {
    keys,
    limiter: {
      async limit({ key }) {
        keys.push(key)
        const next = (counts.get(key) ?? 0) + 1
        counts.set(key, next)
        return { success: next <= maxCalls }
      },
    },
  }
}

function makeEnv(limits: { claim: number; write: number }): {
  env: CommunityWorkerEnv
  claimKeys: string[]
  writeKeys: string[]
} {
  const claim = limiterOf(limits.claim)
  const write = limiterOf(limits.write)
  return {
    env: {
      COMMUNITY: memoryBucket().bucket,
      COMMUNITY_TOKEN: MAINTAINER_TOKEN,
      CLAIM_LIMITER: claim.limiter,
      WRITE_LIMITER: write.limiter,
    },
    claimKeys: claim.keys,
    writeKeys: write.keys,
  }
}

describe('community worker rate limiting', () => {
  test('throttles handle claims per client IP using CLAIM_LIMITER', async () => {
    const { env, claimKeys, writeKeys } = makeEnv({ claim: 2, write: 10 })
    const claim = (ip?: string) =>
      worker.fetch(
        new Request('https://community.etlo.test/handles', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(ip ? { 'cf-connecting-ip': ip } : {}),
          },
          body: JSON.stringify({ handle: 'alex', tokenHash: '0'.repeat(64) }),
        }),
        env,
      )

    expect((await claim('203.0.113.1')).status).toBe(201)
    expect((await claim('203.0.113.1')).status).toBe(409)
    const throttled = await claim('203.0.113.1')
    expect(throttled.status).toBe(429)
    expect(throttled.headers.get('retry-after')).toBe('60')
    expect(await throttled.json()).toEqual({
      problems: [{ path: [], message: 'Too many requests; wait a minute and try again.' }],
    })

    expect((await claim('203.0.113.2')).status).toBe(409)
    expect((await claim()).status).toBe(409)
    expect(claimKeys).toEqual([
      'claim:203.0.113.1',
      'claim:203.0.113.1',
      'claim:203.0.113.1',
      'claim:203.0.113.2',
      'claim:unknown',
    ])
    expect(writeKeys).toEqual([])
  })

  test('throttles non-claim requests with WRITE_LIMITER unless authenticated as maintainer', async () => {
    const { env, writeKeys } = makeEnv({ claim: 1, write: 1 })
    const publish = (token: string) =>
      worker.fetch(
        new Request('https://community.etlo.test/connectors/@alex/helpdesk', {
          method: 'PUT',
          headers: {
            authorization: `Bearer ${token}`,
            'cf-connecting-ip': '203.0.113.9',
            'content-type': 'application/json',
          },
          body: '{}',
        }),
        env,
      )

    expect((await publish('wrong-token')).status).toBe(401)
    expect((await publish('wrong-token')).status).toBe(429)
    expect(writeKeys).toEqual(['write:203.0.113.9', 'write:203.0.113.9'])

    expect((await publish(MAINTAINER_TOKEN)).status).toBe(400)
    expect(writeKeys).toEqual(['write:203.0.113.9', 'write:203.0.113.9'])
  })

  test('rejects oversized bodies with 413 before parsing JSON', async () => {
    const { env } = makeEnv({ claim: 10, write: 10 })
    const largeClaim = await worker.fetch(
      new Request('https://community.etlo.test/handles', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.10',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ handle: 'alex', tokenHash: '0'.repeat(64), padding: 'x'.repeat(5000) }),
      }),
      env,
    )
    expect(largeClaim.status).toBe(413)
    expect(await largeClaim.json()).toEqual({
      problems: [{ path: [], message: 'Request body exceeds the 4096-byte limit.' }],
    })

    const declaredOversize = await worker.fetch(
      new Request('https://community.etlo.test/connectors/@alex/helpdesk', {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${MAINTAINER_TOKEN}`,
          'content-length': String(3 * 1024 * 1024),
          'content-type': 'application/json',
        },
        body: '{}',
      }),
      env,
    )
    expect(declaredOversize.status).toBe(413)
  })
})
