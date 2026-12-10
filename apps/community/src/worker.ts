import { type CommunityBucket, handleCommunityRequest } from '@etlo/connector-sdk/community-handler'

export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

export interface CommunityWorkerEnv {
  COMMUNITY: CommunityBucket
  COMMUNITY_TOKEN?: string
  CLAIM_LIMITER: RateLimiter
  WRITE_LIMITER: RateLimiter
}

const UTF8 = new TextEncoder()
const RATE_LIMIT_PERIOD_SECONDS = 60
const MAX_CLAIM_BODY_BYTES = 4 * 1024
const MAX_WRITE_BODY_BYTES = 2 * 1024 * 1024

function bearerOf(request: Request) {
  const header = request.headers.get('authorization') ?? ''
  return header.startsWith('Bearer ') ? header.slice('Bearer '.length) : ''
}

function constantTimeEquals(a: string, b: string) {
  const bytesA = UTF8.encode(a)
  const bytesB = UTF8.encode(b)
  let differ = bytesA.length ^ bytesB.length
  for (let i = 0; i < Math.max(bytesA.length, bytesB.length); i++) {
    differ |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0)
  }
  return differ === 0
}

function isMaintainerRequest(request: Request, token: string | undefined) {
  if (!token) return false
  const sent = bearerOf(request)
  return sent !== '' && constantTimeEquals(sent, token)
}

function isHandleClaim(request: Request) {
  return request.method === 'POST' && new URL(request.url).pathname === '/handles'
}

function rateLimitBucketOf(request: Request, env: CommunityWorkerEnv) {
  const ip = request.headers.get('cf-connecting-ip')?.trim() || 'unknown'
  if (isHandleClaim(request)) {
    return { limiter: env.CLAIM_LIMITER, key: `claim:${ip}` }
  }
  return { limiter: env.WRITE_LIMITER, key: `write:${ip}` }
}

async function boundedRequest(request: Request, maxBytes: number): Promise<Request | null> {
  const declaredLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) return null
  if (!request.body) return request
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return new Request(request.url, {
    method: request.method,
    headers: request.headers,
    body: merged,
  })
}

export default {
  async fetch(request: Request, env: CommunityWorkerEnv) {
    if (!isMaintainerRequest(request, env.COMMUNITY_TOKEN)) {
      const { limiter, key } = rateLimitBucketOf(request, env)
      const { success } = await limiter.limit({ key })
      if (!success) {
        return Response.json(
          { problems: [{ path: [], message: 'Too many requests; wait a minute and try again.' }] },
          { status: 429, headers: { 'retry-after': String(RATE_LIMIT_PERIOD_SECONDS) } },
        )
      }
    }
    const maxBytes = isHandleClaim(request) ? MAX_CLAIM_BODY_BYTES : MAX_WRITE_BODY_BYTES
    const checkedRequest = await boundedRequest(request, maxBytes)
    if (!checkedRequest) {
      return Response.json(
        { problems: [{ path: [], message: `Request body exceeds the ${maxBytes}-byte limit.` }] },
        { status: 413 },
      )
    }
    return handleCommunityRequest(checkedRequest, env.COMMUNITY, env.COMMUNITY_TOKEN ?? '')
  },
}
