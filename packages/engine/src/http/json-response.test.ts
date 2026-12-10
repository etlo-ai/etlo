import { describe, expect, test } from 'bun:test'
import { jsonResponse } from './json-response.ts'

describe('jsonResponse', () => {
  test('strips content-length and gzips large frozen & dynamic JSON responses while respecting q=0 and Vary', async () => {
    const bigPayload = Object.freeze({
      rows: Array.from({ length: 600 }, (_, i) => ({ i, text: `row-value-${i}-padding-for-gzip-threshold` })),
    })
    const gzipReq = new Request('http://etlo.local/api/test', {
      headers: { 'accept-encoding': 'br, gzip;q=0.8' },
    })
    const res1 = jsonResponse(gzipReq, bigPayload, 200, { 'content-length': '999999', vary: 'Origin' })
    expect(res1.headers.get('content-encoding')).toBe('gzip')
    expect(res1.headers.get('content-length')).toBeNull()
    expect(res1.headers.get('vary')?.toLowerCase()).toContain('origin')
    expect(res1.headers.get('vary')?.toLowerCase()).toContain('accept-encoding')
    const decoded1 = JSON.parse(
      new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await res1.arrayBuffer()))),
    )
    expect(decoded1).toEqual(bigPayload)

    const res2 = jsonResponse(gzipReq, bigPayload, 200, { vary: 'Accept-Encoding' })
    expect(res2.headers.get('content-encoding')).toBe('gzip')
    expect(res2.headers.get('vary')).toBe('Accept-Encoding')

    const optOutReq = new Request('http://etlo.local/api/test', {
      headers: { 'accept-encoding': 'gzip;q=0' },
    })
    const plainFrozen = jsonResponse(optOutReq, bigPayload, 200, {})
    expect(plainFrozen.headers.get('content-encoding')).toBeNull()
    expect(await plainFrozen.json()).toEqual(bigPayload)

    const dynamicPayload = { rows: bigPayload.rows.slice() }
    const dynGzip = jsonResponse(gzipReq, dynamicPayload, 200, { 'content-length': '12345' })
    expect(dynGzip.headers.get('content-encoding')).toBe('gzip')
    expect(dynGzip.headers.get('content-length')).toBeNull()
    const dynPlain = jsonResponse(optOutReq, dynamicPayload, 200, {})
    expect(dynPlain.headers.get('content-encoding')).toBeNull()

    const smallFrozen = Object.freeze({ ok: true })
    const smallRes = jsonResponse(gzipReq, smallFrozen, 200, {})
    expect(smallRes.headers.get('content-encoding')).toBeNull()
    expect(smallRes.headers.get('vary')).toBeNull()

    expect(() => jsonResponse(gzipReq, undefined, 200, {})).toThrow(TypeError)
  })
})
