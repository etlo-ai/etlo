import type { Database } from 'bun:sqlite'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { NotAMember, type Principal, type SessionUse } from './principal.ts'
import { roleOf, type MemberRow } from './members.ts'

// better-auth: default session updateAge is 24h; older active sessions delegate back to Better Auth for sliding refresh.
const SESSION_UPDATE_AGE_MS = 24 * 60 * 60 * 1000
const BASE64_SHA256_LEN = 44
const MAX_VERIFIED_SIGNATURES = 4_096

interface FastSessionRow {
  expiresAt: string | number
  updatedAt: string | number
  userId: string
  name: string
  email: string
  role: string | null
}

export type FastAuthResult =
  | { readonly kind: 'authenticated'; readonly principal: Principal }
  | { readonly kind: 'unauthenticated' }
  | { readonly kind: 'fallback' }

function parseCookieValue(cookieHeader: string, cookieName: string): string | null {
  const parts = cookieHeader.split(';')
  for (const part of parts) {
    const trimmed = part.trim()
    if (!trimmed.startsWith(cookieName) || trimmed.charCodeAt(cookieName.length) !== 0x3d) continue
    return trimmed.slice(cookieName.length + 1)
  }
  return null
}

function parseTimestampMs(raw: string | number): number {
  if (typeof raw === 'number') return raw
  return Date.parse(raw)
}

function verifySignedToken(rawEncoded: string, secret: string): string | null {
  let decoded: string
  try {
    decoded = decodeURIComponent(rawEncoded)
  } catch {
    return null
  }
  const dot = decoded.lastIndexOf('.')
  if (dot <= 0) return null
  const token = decoded.slice(0, dot)
  const signature = decoded.slice(dot + 1)
  if (signature.length !== BASE64_SHA256_LEN) return null
  const got = Buffer.from(signature, 'base64')
  const expected = createHmac('sha256', secret).update(token).digest()
  if (got.length !== expected.length || !timingSafeEqual(got, expected)) return null
  return token
}

function extractSessionToken(
  headers: Headers,
  cookieName: string,
  verifySigned: (rawEncoded: string) => string | null,
):
  | { readonly kind: 'token'; readonly token: string }
  | { readonly kind: 'invalid' }
  | { readonly kind: 'fallback' } {
  const cookieHeader = headers.get('cookie')
  const authHeader = headers.get('authorization')
  const cookieValue = cookieHeader ? parseCookieValue(cookieHeader, cookieName) : null

  if (cookieValue !== null) {
    if (authHeader !== null) return { kind: 'fallback' }
    const token = verifySigned(cookieValue)
    return token === null ? { kind: 'invalid' } : { kind: 'token', token }
  }

  if (authHeader !== null) {
    if (!authHeader.startsWith('Bearer ')) return { kind: 'invalid' }
    const raw = authHeader.slice('Bearer '.length).trim()
    if (raw === '') return { kind: 'invalid' }
    if (raw.includes('.')) {
      const verified = verifySigned(raw)
      return verified === null ? { kind: 'invalid' } : { kind: 'token', token: verified }
    }
    return { kind: 'token', token: raw }
  }

  return { kind: 'invalid' }
}

function needsBetterAuthFallback(row: FastSessionRow, use: SessionUse, nowMs: number): boolean {
  const expiresAtMs = parseTimestampMs(row.expiresAt)
  if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return true
  if (use !== 'activity') return false
  const updatedAtMs = parseTimestampMs(row.updatedAt)
  return !Number.isFinite(updatedAtMs) || nowMs - updatedAtMs >= SESSION_UPDATE_AGE_MS
}

export class FastSessionVerifier {
  private readonly cookieName: string
  private readonly stmt: ReturnType<Database['prepare']>
  private readonly verifiedSignatures = new Map<string, string>()

  constructor(
    db: Database,
    private readonly secret: string,
    secureCookies: boolean,
  ) {
    this.cookieName = secureCookies ? '__Secure-better-auth.session_token' : 'better-auth.session_token'
    this.stmt = db.prepare(
      `select s.expiresAt as expiresAt, s.updatedAt as updatedAt,
              u.id as userId, u.name as name, u.email as email, m.role as role
       from "session" s
       join "user" u on u.id = s.userId
       left join "member" m on m.userId = u.id
       where s.token = ?
       limit 1`,
    )
  }

  private verifySigned(rawEncoded: string): string | null {
    const cached = this.verifiedSignatures.get(rawEncoded)
    if (cached !== undefined) return cached
    const token = verifySignedToken(rawEncoded, this.secret)
    if (token === null) return null
    if (this.verifiedSignatures.size >= MAX_VERIFIED_SIGNATURES) {
      const oldest = this.verifiedSignatures.keys().next().value
      if (oldest !== undefined) this.verifiedSignatures.delete(oldest)
    }
    this.verifiedSignatures.set(rawEncoded, token)
    return token
  }

  verify(request: Request, use: SessionUse, nowMs = Date.now()): FastAuthResult {
    const extracted = extractSessionToken(request.headers, this.cookieName, (raw) => this.verifySigned(raw))
    if (extracted.kind === 'fallback') return { kind: 'fallback' }
    if (extracted.kind === 'invalid') return { kind: 'unauthenticated' }

    const row = this.stmt.get(extracted.token) as FastSessionRow | null
    if (!row) return { kind: 'unauthenticated' }
    if (needsBetterAuthFallback(row, use, nowMs)) return { kind: 'fallback' }

    const role = row.role === null ? undefined : roleOf({ role: row.role } as MemberRow)
    if (!role) throw new NotAMember()
    return {
      kind: 'authenticated',
      principal: { subject: { id: row.userId, name: row.name, email: row.email }, role },
    }
  }
}
