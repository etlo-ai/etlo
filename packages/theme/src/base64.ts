const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
const LOOKUP = new Int8Array(128).fill(-1)
for (let i = 0; i < ALPHABET.length; i++) LOOKUP[ALPHABET.charCodeAt(i)] = i

type NativeBase64Bytes = Uint8Array & { toBase64?: () => string }
type NativeBase64Ctor = typeof Uint8Array & {
  fromBase64?: (text: string, options?: { lastChunkHandling?: string }) => Uint8Array
}

export function base64Length(bytes: number) {
  return Math.ceil(bytes / 3) * 4
}

export function toBase64(bytes: Uint8Array): string {
  const native = (bytes as NativeBase64Bytes).toBase64
  if (typeof native === 'function') return native.call(bytes)
  return encodeBase64Fallback(bytes)
}

function encodeBase64Fallback(bytes: Uint8Array): string {
  const parts: string[] = []
  for (let at = 0; at < bytes.length; at += 3) {
    parts.push(encodeTriplet(bytes[at] ?? 0, bytes[at + 1], bytes[at + 2]))
  }
  return parts.join('')
}

function encodeTriplet(a: number, b: number | undefined, c: number | undefined): string {
  const word = (a << 16) | ((b ?? 0) << 8) | (c ?? 0)
  return (
    (ALPHABET[(word >> 18) & 63] ?? '') +
    (ALPHABET[(word >> 12) & 63] ?? '') +
    (b === undefined ? '=' : (ALPHABET[(word >> 6) & 63] ?? '')) +
    (c === undefined ? '=' : (ALPHABET[word & 63] ?? ''))
  )
}

export function fromBase64(text: string): Uint8Array | undefined {
  if (text.length % 4 !== 0) return undefined
  const nativeFrom = (Uint8Array as NativeBase64Ctor).fromBase64
  if (typeof nativeFrom === 'function') {
    const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
    try {
      const bytes = nativeFrom(text, { lastChunkHandling: 'strict' })
      // JS: Uint8Array.fromBase64 ignores ASCII whitespace, so verify decoded length matches unspaced length.
      return bytes.length === (text.length / 4) * 3 - padding ? bytes : undefined
    } catch {
      return undefined
    }
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return undefined
  return decodeBase64Fallback(text)
}

function decodeBase64Fallback(text: string): Uint8Array {
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  const bytes = new Uint8Array((text.length / 4) * 3 - padding)
  let filled = 0
  for (let at = 0; at < text.length; at += 4) {
    const word = decodeQuad(text, at)
    if (filled < bytes.length) bytes[filled++] = (word >> 16) & 255
    if (filled < bytes.length) bytes[filled++] = (word >> 8) & 255
    if (filled < bytes.length) bytes[filled++] = word & 255
  }
  return bytes
}

function decodeQuad(text: string, at: number): number {
  return (
    ((LOOKUP[text.charCodeAt(at)] ?? 0) << 18) |
    ((LOOKUP[text.charCodeAt(at + 1)] ?? 0) << 12) |
    ((LOOKUP[text.charCodeAt(at + 2)] ?? 0) << 6) |
    (LOOKUP[text.charCodeAt(at + 3)] ?? 0)
  )
}
