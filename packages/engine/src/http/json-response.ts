const GZIP_THRESHOLD_BYTES = 16_384
const utf8Encoder = new TextEncoder()

interface PreEncodedJson {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly compressible: boolean
  gzip: Uint8Array<ArrayBuffer> | null
}

const preEncodedJsonCache = new WeakMap<object, PreEncodedJson>()

function acceptsGzip(request: Request) {
  const header = request.headers.get('accept-encoding')
  if (!header) return false
  return header.split(',').some((part) => {
    const [encoding, ...params] = part.split(';').map((segment) => segment.trim().toLowerCase())
    if (encoding !== 'gzip') return false
    const quality = params.find((param) => param.startsWith('q='))
    return quality === undefined || Number(quality.slice(2)) > 0
  })
}

function appendVary(headers: Headers, headerName: string) {
  const existing = headers.get('vary')
  if (!existing) {
    headers.set('vary', headerName)
    return
  }
  const listed = existing.split(',').map((item) => item.trim().toLowerCase())
  if (!listed.includes(headerName.toLowerCase())) headers.append('vary', headerName)
}

function preEncodedJsonOf(body: object): PreEncodedJson {
  const existing = preEncodedJsonCache.get(body)
  if (existing !== undefined) return existing
  const serialized = JSON.stringify(body)
  if (serialized === undefined) throw new TypeError('Response body is not JSON-serializable')
  const bytes = utf8Encoder.encode(serialized)
  const entry: PreEncodedJson = { bytes, compressible: bytes.byteLength >= GZIP_THRESHOLD_BYTES, gzip: null }
  preEncodedJsonCache.set(body, entry)
  return entry
}

function respondPreEncodedJson(
  request: Request,
  entry: PreEncodedJson,
  status: number,
  responseHeaders: Headers,
) {
  if (!entry.compressible) return new Response(entry.bytes, { status, headers: responseHeaders })
  appendVary(responseHeaders, 'accept-encoding')
  if (!acceptsGzip(request)) return new Response(entry.bytes, { status, headers: responseHeaders })
  entry.gzip ??= Bun.gzipSync(entry.bytes, { level: 1 })
  responseHeaders.set('content-encoding', 'gzip')
  responseHeaders.delete('content-length')
  return new Response(entry.gzip, { status, headers: responseHeaders })
}

export function jsonResponse(
  request: Request,
  body: unknown,
  status: number,
  headers: Headers | Record<string, string>,
) {
  const responseHeaders = new Headers(headers)
  responseHeaders.set('content-type', 'application/json; charset=utf-8')
  if (status === 200 && body !== null && typeof body === 'object' && Object.isFrozen(body)) {
    return respondPreEncodedJson(request, preEncodedJsonOf(body), status, responseHeaders)
  }
  const serialized = JSON.stringify(body)
  if (serialized === undefined) throw new TypeError('Response body is not JSON-serializable')
  if (serialized.length * 3 < GZIP_THRESHOLD_BYTES) {
    return new Response(serialized, { status, headers: responseHeaders })
  }
  const bytes = utf8Encoder.encode(serialized)
  if (bytes.byteLength < GZIP_THRESHOLD_BYTES) {
    return new Response(bytes, { status, headers: responseHeaders })
  }
  appendVary(responseHeaders, 'accept-encoding')
  if (!acceptsGzip(request)) {
    return new Response(bytes, { status, headers: responseHeaders })
  }
  responseHeaders.set('content-encoding', 'gzip')
  responseHeaders.delete('content-length')
  return new Response(Bun.gzipSync(bytes, { level: 1 }), { status, headers: responseHeaders })
}
