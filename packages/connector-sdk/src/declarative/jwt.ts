export interface JwtToSign {
  algorithm: 'RS256' | 'ES256'
  key: string
  header: Record<string, string>
  claims: Record<string, unknown>
  lifetimeMs: number
}

const ALGORITHMS = {
  RS256: { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
  ES256: { name: 'ECDSA', namedCurve: 'P-256', hash: 'SHA-256' },
} as const

const PKCS8 = /-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/

export async function signJwt(input: JwtToSign, now = Date.now()) {
  const algorithm = ALGORITHMS[input.algorithm]
  const key = await importKey(input.key, input.algorithm)
  const iat = Math.floor(now / 1000)
  const exp = iat + Math.max(1, Math.floor(input.lifetimeMs / 1000))
  const header = { typ: 'JWT', ...input.header, alg: input.algorithm }
  const claims = { ...input.claims, iat, exp }
  const unsigned = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(claims))}`
  // RFC: JWS (RFC 7518 §3.4) takes an ES256 signature as r||s, the form crypto.subtle.sign gives for ECDSA.
  const signature = await crypto.subtle.sign(algorithm, key, new TextEncoder().encode(unsigned))
  const encoded = base64url(new Uint8Array(signature))
  return { jwt: `${unsigned}.${encoded}`, expiresAt: exp * 1000 }
}

async function importKey(pem: string, algorithm: JwtToSign['algorithm']) {
  const der = pkcs8Der(pem)
  try {
    return await crypto.subtle.importKey('pkcs8', der, ALGORITHMS[algorithm], false, ['sign'])
  } catch {
    const kind = algorithm === 'RS256' ? 'an RSA key' : 'a P-256 EC key'
    throw new Error(`auth: the private key isn't ${kind}, which ${algorithm} signs with`)
  }
}

function pkcs8Der(pem: string) {
  const text = pem.replaceAll('\\n', '\n')
  if (/-----BEGIN (RSA |EC |ENCRYPTED )PRIVATE KEY-----/.test(text)) {
    throw new Error(
      'auth: the private key is PEM, but not an unencrypted PKCS#8 key (BEGIN PRIVATE KEY); convert it with ' +
        '`openssl pkcs8 -topk8 -nocrypt`',
    )
  }
  const body = PKCS8.exec(text)?.[1]?.replace(/\s+/g, '')
  if (!body) {
    throw new Error('auth: the private key is not PEM text that begins with -----BEGIN PRIVATE KEY-----')
  }
  try {
    return Uint8Array.from(atob(body), (char) => char.charCodeAt(0))
  } catch {
    throw new Error("auth: the private key's PEM text isn't valid base64")
  }
}

function base64url(value: string | Uint8Array) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}
