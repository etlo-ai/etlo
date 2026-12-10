import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { Database as Sqlite } from 'bun:sqlite'
import { ACCESS_TOKEN_PREFIX } from '@etlo/connector-sdk'

type AccessTokenRole = 'viewer'

export type AccessTokenCreatorKind = 'member' | 'local'

interface AccessTokenCreator {
  kind: AccessTokenCreatorKind
  id: string
  name: string
}

export interface AccessTokenSummary {
  id: string
  name: string
  role: AccessTokenRole
  hint: string
  creator: AccessTokenCreator
  createdAt: string
  lastUsedAt: string | null
}

export interface CreatedAccessToken extends AccessTokenSummary {
  token: string
}

export interface NewAccessToken {
  name: string
  role: AccessTokenRole
  creator: AccessTokenCreator
  at: Date
}

export type AccessTokenScope = { kind: 'all' } | { kind: 'createdBy'; creatorId: string }

const ENTROPY_BYTES = 32

const HINT_CHARS = 4

interface AccessTokenRow {
  id: string
  name: string
  role: AccessTokenRole
  creator_kind: AccessTokenCreatorKind
  creator_id: string
  creator_name: string
  hint: string
  created_at: string
  last_used_at: string | null
}

const SUMMARY_COLUMNS =
  'id, name, role, creator_kind, creator_id, creator_name, hint, created_at, last_used_at'

function summaryOf(row: AccessTokenRow): AccessTokenSummary {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    hint: row.hint,
    creator: { kind: row.creator_kind, id: row.creator_id, name: row.creator_name },
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }
}

const digestOf = (raw: string) => createHash('sha256').update(raw).digest()

const MARK_USED_THROTTLE_MS = 60_000

export class AccessTokens {
  private readonly verifyStmt: ReturnType<Sqlite['prepare']>
  private readonly markUsedStmt: ReturnType<Sqlite['prepare']>
  private readonly lastMarkedAt = new Map<string, number>()

  constructor(private readonly db: Sqlite) {
    this.verifyStmt = db.prepare(
      `select ${SUMMARY_COLUMNS}, token_hash from access_tokens where token_hash = ? and revoked_at is null limit 1`,
    )
    this.markUsedStmt = db.prepare(
      'update access_tokens set last_used_at = ? where id = ? and revoked_at is null',
    )
  }

  create({ name, role, creator, at }: NewAccessToken): CreatedAccessToken {
    const secret = randomBytes(ENTROPY_BYTES).toString('base64url')
    const token = `${ACCESS_TOKEN_PREFIX}${secret}`
    const hint = `${ACCESS_TOKEN_PREFIX}…${secret.slice(-HINT_CHARS)}`
    const summary: AccessTokenSummary = {
      id: randomUUID(),
      name,
      role,
      hint,
      creator,
      createdAt: at.toISOString(),
      lastUsedAt: null,
    }
    this.db
      .query(
        `insert into access_tokens (id, name, role, creator_kind, creator_id, creator_name, token_hash, hint, created_at)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        summary.id,
        name,
        role,
        creator.kind,
        creator.id,
        creator.name,
        digestOf(token),
        hint,
        summary.createdAt,
      )
    return { ...summary, token }
  }

  list(scope: AccessTokenScope): AccessTokenSummary[] {
    const live = `select ${SUMMARY_COLUMNS} from access_tokens where revoked_at is null`
    const order = 'order by created_at desc, id'
    const rows =
      scope.kind === 'all'
        ? this.db.query<AccessTokenRow, []>(`${live} ${order}`).all()
        : this.db.query<AccessTokenRow, [string]>(`${live} and creator_id = ? ${order}`).all(scope.creatorId)
    return rows.map(summaryOf)
  }

  find(id: string): AccessTokenSummary | undefined {
    const row = this.db
      .query<AccessTokenRow, [string]>(
        `select ${SUMMARY_COLUMNS} from access_tokens where id = ? and revoked_at is null`,
      )
      .get(id)
    return row ? summaryOf(row) : undefined
  }

  revoke(id: string, at: Date): void {
    this.lastMarkedAt.delete(id)
    this.db
      .query('update access_tokens set revoked_at = ? where id = ? and revoked_at is null')
      .run(at.toISOString(), id)
  }

  verify(raw: string): AccessTokenSummary | undefined {
    const presented = digestOf(raw)
    const row = this.verifyStmt.get(presented) as (AccessTokenRow & { token_hash: Uint8Array }) | null
    if (!row) return undefined
    if (presented.length !== row.token_hash.length || !timingSafeEqual(presented, row.token_hash)) {
      return undefined
    }
    return summaryOf(row)
  }

  markUsed(id: string, at: Date): void {
    const atMs = at.getTime()
    const previousMs = this.lastMarkedAt.get(id)
    if (previousMs !== undefined && atMs >= previousMs && atMs - previousMs < MARK_USED_THROTTLE_MS) {
      return
    }
    this.lastMarkedAt.set(id, atMs)
    this.markUsedStmt.run(at.toISOString(), id)
  }
}
