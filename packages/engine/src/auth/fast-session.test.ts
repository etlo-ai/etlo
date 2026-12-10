import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { createHmac } from 'node:crypto'
import { FastSessionVerifier } from './fast-session.ts'
import { NotAMember } from './principal.ts'

const SECRET = 'test-fast-session-secret-0123456789abcdef'

function sign(token: string, secret = SECRET): string {
  const sig = createHmac('sha256', secret).update(token).digest('base64')
  return encodeURIComponent(`${token}.${sig}`)
}

function openAuthDb() {
  const db = new Database(':memory:')
  db.exec(`
    create table "user" (id text primary key, name text not null, email text not null);
    create table "member" (id text primary key, userId text not null, role text not null);
    create table "session" (id text primary key, token text not null, userId text not null, expiresAt integer not null, updatedAt integer not null);
  `)
  return db
}

const dbs: Database[] = []
afterEach(() => {
  for (const db of dbs.splice(0)) db.close()
})

function setupDb() {
  const db = openAuthDb()
  dbs.push(db)
  const now = 1_700_000_000_000
  db.run(`insert into "user" values ('u1', 'Ada', 'ada@etlo.local')`)
  db.run(`insert into "member" values ('m1', 'u1', 'owner')`)
  db.run(`insert into "session" values ('s1', 'tok_valid', 'u1', ?, ?)`, [now + 3_600_000, now])

  db.run(`insert into "user" values ('u2', 'Expired', 'exp@etlo.local')`)
  db.run(`insert into "member" values ('m2', 'u2', 'viewer')`)
  db.run(`insert into "session" values ('s2', 'tok_expired', 'u2', ?, ?)`, [now - 1, now - 10_000])

  db.run(`insert into "user" values ('u3', 'Stale', 'stale@etlo.local')`)
  db.run(`insert into "member" values ('m3', 'u3', 'member')`)
  db.run(`insert into "session" values ('s3', 'tok_stale', 'u3', ?, ?)`, [
    now + 3_600_000,
    now - 24 * 60 * 60 * 1000,
  ])

  db.run(`insert into "user" values ('u4', 'Outsider', 'out@etlo.local')`)
  db.run(`insert into "session" values ('s4', 'tok_nomember', 'u4', ?, ?)`, [now + 3_600_000, now])
  return { db, now }
}

describe('FastSessionVerifier', () => {
  test('verifies signed cookies, ignores prefix-colliding cookie names, and honors secure cookie prefix', () => {
    const { db, now } = setupDb()
    const verifier = new FastSessionVerifier(db, SECRET, false)
    const req = new Request('http://etlo.local/api/overview', {
      headers: {
        cookie: `better-auth.session_token_extra=junk; better-auth.session_token=${sign('tok_valid')}`,
      },
    })
    const res = verifier.verify(req, 'activity', now)
    expect(res).toEqual({
      kind: 'authenticated',
      principal: { subject: { id: 'u1', name: 'Ada', email: 'ada@etlo.local' }, role: 'owner' },
    })

    const secureVerifier = new FastSessionVerifier(db, SECRET, true)
    expect(secureVerifier.verify(req, 'activity', now)).toEqual({ kind: 'unauthenticated' })
    const secureReq = new Request('http://etlo.local/api/overview', {
      headers: { cookie: `__Secure-better-auth.session_token=${sign('tok_valid')}` },
    })
    expect(secureVerifier.verify(secureReq, 'activity', now).kind).toBe('authenticated')
  })

  test('falls back when both cookie and authorization headers are sent, or when session is expired or due for 24h refresh', () => {
    const { db, now } = setupDb()
    const verifier = new FastSessionVerifier(db, SECRET, false)

    const dual = new Request('http://etlo.local/api/overview', {
      headers: {
        cookie: `better-auth.session_token=${sign('tok_valid')}`,
        authorization: `Bearer ${sign('tok_valid')}`,
      },
    })
    expect(verifier.verify(dual, 'activity', now)).toEqual({ kind: 'fallback' })

    const expired = new Request('http://etlo.local/api/overview', {
      headers: { authorization: `Bearer ${sign('tok_expired')}` },
    })
    expect(verifier.verify(expired, 'recheck', now)).toEqual({ kind: 'fallback' })

    const stale = new Request('http://etlo.local/api/overview', {
      headers: { authorization: 'Bearer tok_stale' },
    })
    expect(verifier.verify(stale, 'activity', now)).toEqual({ kind: 'fallback' })
    expect(verifier.verify(stale, 'recheck', now).kind).toBe('authenticated')
  })

  test('rejects malformed, tampered, short-signature, unknown, and revoked tokens; throws NotAMember when member row is absent', () => {
    const { db, now } = setupDb()
    const verifier = new FastSessionVerifier(db, SECRET, false)

    for (const headers of [
      {},
      { authorization: 'Basic abc' },
      { authorization: 'Bearer   ' },
      { cookie: 'better-auth.session_token=%E0%A4%A' },
      { cookie: 'better-auth.session_token=.onlysig' },
      { cookie: 'better-auth.session_token=nodot' },
      { cookie: 'better-auth.session_token=tok_valid.short' },
      { cookie: `better-auth.session_token=${sign('tok_valid', 'wrong-secret')}` },
      { authorization: `Bearer ${sign('tok_unknown')}` },
    ] as Record<string, string>[]) {
      const req = new Request('http://etlo.local/api/overview', { headers })
      expect(verifier.verify(req, 'activity', now)).toEqual({ kind: 'unauthenticated' })
    }

    const noMember = new Request('http://etlo.local/api/overview', {
      headers: { authorization: `Bearer ${sign('tok_nomember')}` },
    })
    expect(() => verifier.verify(noMember, 'activity', now)).toThrow(NotAMember)

    const validReq = new Request('http://etlo.local/api/overview', {
      headers: { authorization: `Bearer ${sign('tok_valid')}` },
    })
    expect(verifier.verify(validReq, 'activity', now).kind).toBe('authenticated')
    expect(verifier.verify(validReq, 'activity', now).kind).toBe('authenticated')
    db.run(`delete from "session" where token = 'tok_valid'`)
    expect(verifier.verify(validReq, 'activity', now)).toEqual({ kind: 'unauthenticated' })
  })

  test('falls back on exact expiry boundary (expiresAt === now), handles ISO timestamps, and bounds the signature cache', () => {
    const { db, now } = setupDb()
    db.run(`insert into "session" values ('s_eq', 'tok_exact_exp', 'u1', ?, ?)`, [now, now])
    db.run(`insert into "session" values ('s_iso', 'tok_iso', 'u1', ?, ?)`, [
      new Date(now + 60_000).toISOString(),
      new Date(now).toISOString(),
    ])
    const verifier = new FastSessionVerifier(db, SECRET, false)

    const exactReq = new Request('http://etlo.local/api/overview', {
      headers: { authorization: `Bearer ${sign('tok_exact_exp')}` },
    })
    expect(verifier.verify(exactReq, 'recheck', now)).toEqual({ kind: 'fallback' })

    const isoReq = new Request('http://etlo.local/api/overview', {
      headers: { authorization: `Bearer ${sign('tok_iso')}` },
    })
    expect(verifier.verify(isoReq, 'activity', now).kind).toBe('authenticated')

    for (let i = 0; i < 4_105; i += 1) {
      const req = new Request('http://etlo.local/api/overview', {
        headers: { cookie: `better-auth.session_token=${sign(`tok_lru_${i}`)}` },
      })
      expect(verifier.verify(req, 'recheck', now)).toEqual({ kind: 'unauthenticated' })
    }
    const cache = (verifier as unknown as { verifiedSignatures: Map<string, string> }).verifiedSignatures
    expect(cache.size).toBe(4_096)
  })
})
