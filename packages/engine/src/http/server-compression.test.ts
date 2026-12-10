import { afterEach, describe, expect, test } from 'bun:test'
import { simulateReadableStream } from 'ai'
import { MockLanguageModelV4 } from 'ai/test'
import {
  cleanup,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  serveTestWorkspaces,
} from '../testing/harness.ts'

afterEach(cleanup)

const LARGE_SQL = "SELECT i, repeat('dashboard-row-value-', 40) AS text FROM range(50) AS t(i)"
const SMALL_SQL = 'SELECT 1 AS value'

function okModel() {
  const usage = {
    inputTokens: { total: 1, noCache: 1, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 1, text: 1, reasoning: undefined },
  }
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: [
          { type: 'stream-start' as const, warnings: [] },
          { type: 'text-start' as const, id: 't' },
          { type: 'text-delta' as const, id: 't', delta: 'ok' },
          { type: 'text-end' as const, id: 't' },
          { type: 'finish' as const, finishReason: { unified: 'stop' as const, raw: undefined }, usage },
        ],
      }),
    }),
  })
}

async function compressionServer() {
  const engine = await openTestEngine({ languageModel: async () => okModel() })
  const server = serveTestWorkspaces(
    { engines: new Map([['local', engine]]), defaultId: 'local' },
    { dev: true },
  )
  const base = `http://127.0.0.1:${server.port}`
  return { base }
}

const sharedServer = onceForAllTests(compressionServer)

function queryRequest(
  base: string,
  sql: string,
  extraHeaders: Record<string, string> = {},
  options: { decompress?: boolean } = {},
) {
  return fetch(`${base}/api/query`, {
    method: 'POST',
    headers: {
      authorization: 'Bearer t',
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify({ sql }),
    ...options,
  })
}

function varyTokens(response: Response) {
  return (response.headers.get('vary') ?? '')
    .split(',')
    .map((token) => token.trim().toLowerCase())
    .filter(Boolean)
}

describe('HTTP gzip compression', () => {
  test('compresses JSON responses at or above 16 KB when the client accepts gzip', async () => {
    const { base } = await sharedServer()

    const uncompressed = await queryRequest(
      base,
      LARGE_SQL,
      { 'accept-encoding': 'identity' },
      { decompress: false },
    )
    const rawUncompressed = new Uint8Array(await uncompressed.arrayBuffer())
    expect(uncompressed.status).toBe(200)
    expect(uncompressed.headers.get('content-encoding')).toBeNull()
    expect(rawUncompressed.byteLength).toBeGreaterThanOrEqual(16_384)
    expect(varyTokens(uncompressed)).toEqual(['accept-encoding'])

    const rawGzipped = await queryRequest(
      base,
      LARGE_SQL,
      { 'accept-encoding': 'gzip' },
      { decompress: false },
    )
    const wireBytes = new Uint8Array(await rawGzipped.arrayBuffer())
    expect(rawGzipped.status).toBe(200)
    expect(rawGzipped.headers.get('content-encoding')).toBe('gzip')
    expect(rawGzipped.headers.get('content-type')).toContain('application/json')
    expect(varyTokens(rawGzipped)).toEqual(['accept-encoding'])
    expect(wireBytes.byteLength).toBeLessThan(rawUncompressed.byteLength / 5)

    const uncompressedBody = JSON.parse(new TextDecoder().decode(rawUncompressed)) as Record<string, unknown>
    const gunzippedBody = JSON.parse(new TextDecoder().decode(Bun.gunzipSync(wireBytes))) as Record<
      string,
      unknown
    >
    expect({ ...gunzippedBody, durationMs: 0 }).toEqual({ ...uncompressedBody, durationMs: 0 })

    const transparent = await queryRequest(base, LARGE_SQL, { 'accept-encoding': 'gzip' })
    expect(transparent.status).toBe(200)
    expect(transparent.headers.get('content-encoding')).toBe('gzip')
    const transparentBody = (await transparent.json()) as Record<string, unknown>
    expect({ ...transparentBody, durationMs: 0 }).toEqual({ ...gunzippedBody, durationMs: 0 })
  })

  test('leaves JSON responses below 16 KB uncompressed even when the client accepts gzip', async () => {
    const { base } = await sharedServer()

    const small = await queryRequest(base, SMALL_SQL, { 'accept-encoding': 'gzip' }, { decompress: false })
    const body = await small.text()
    expect(small.status).toBe(200)
    expect(Buffer.byteLength(body)).toBeLessThan(16_384)
    expect(small.headers.get('content-encoding')).toBeNull()
    expect(small.headers.get('vary')).toBeNull()
    expect(JSON.parse(body)).toMatchObject({ rows: [{ value: 1 }] })

    const justBelow = await queryRequest(
      base,
      "SELECT repeat('a', 500) AS pad FROM range(30)",
      { 'accept-encoding': 'gzip' },
      { decompress: false },
    )
    const justBelowText = await justBelow.text()
    expect(Buffer.byteLength(justBelowText)).toBeGreaterThan(15_000)
    expect(Buffer.byteLength(justBelowText)).toBeLessThan(16_384)
    expect(justBelow.headers.get('content-encoding')).toBeNull()

    const justAbove = await queryRequest(
      base,
      "SELECT repeat('a', 500) AS pad FROM range(35)",
      { 'accept-encoding': 'gzip' },
      { decompress: false },
    )
    expect(justAbove.headers.get('content-encoding')).toBe('gzip')
    const decoded = new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await justAbove.arrayBuffer())))
    expect(Buffer.byteLength(decoded)).toBeGreaterThanOrEqual(16_384)
  })

  test('does not compress when Accept-Encoding omits gzip or sets q=0', async () => {
    const { base } = await sharedServer()

    for (const acceptEncoding of ['identity', 'br', 'gzip;q=0', 'deflate, gzip; q=0.0']) {
      const response = await queryRequest(
        base,
        LARGE_SQL,
        { 'accept-encoding': acceptEncoding },
        { decompress: false },
      )
      expect(response.status).toBe(200)
      expect(response.headers.get('content-encoding')).toBeNull()
      const parsed = (await response.json()) as { rows: unknown[] }
      expect(parsed.rows).toHaveLength(50)
    }
  })

  test('preserves both origin and accept-encoding in Vary when CORS and gzip both apply', async () => {
    const { base } = await sharedServer()

    const response = await queryRequest(
      base,
      LARGE_SQL,
      { origin: 'http://localhost:5173', 'accept-encoding': 'gzip' },
      { decompress: false },
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('http://localhost:5173')
    expect(response.headers.get('content-encoding')).toBe('gzip')
    const vary = varyTokens(response)
    expect(vary).toContain('origin')
    expect(vary).toContain('accept-encoding')
    expect(new Set(vary).size).toBe(vary.length)
  })

  test('leaves streaming routes unbuffered and uncompressed', async () => {
    const { base } = await sharedServer()

    const events = await fetch(`${base}/api/events`, {
      headers: { authorization: 'Bearer t', 'accept-encoding': 'gzip' },
      decompress: false,
    })
    expect(events.status).toBe(200)
    expect(events.headers.get('content-encoding')).toBeNull()
    expect(events.headers.get('content-type')).toContain('text/event-stream')
    const reader = events.body!.pipeThrough(new TextDecoderStream()).getReader()
    onCleanup(() => reader.cancel())
    const firstChunk = await reader.read()
    expect(firstChunk.value).toContain(': connected')

    const chat = await fetch(`${base}/api/chat`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer t',
        'content-type': 'application/json',
        'accept-encoding': 'gzip',
      },
      body: JSON.stringify({
        messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi' }] }],
      }),
      decompress: false,
    })
    expect(chat.status).toBe(200)
    expect(chat.headers.get('content-encoding')).toBeNull()
    expect(await chat.text()).toContain('ok')
  })
})
