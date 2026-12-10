import type { Database as Sqlite } from 'bun:sqlite'
import type { SignInId } from '../../shared/types.ts'

export interface TurnRecord {
  id: string
  userId: string
  model: string | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  startedAt: string
  endedAt: string
  threadId: string | null
}

export interface CliSession {
  signIn: SignInId
  id: string
  instructionsHash: string | null
}

export interface ThreadRecord {
  id: string
  userId: string
  title: string | null
  createdAt: string
  updatedAt: string
  cliSession: CliSession | null
}

export type ThreadMessages = unknown[]

export interface StoredThread extends ThreadRecord {
  messages: ThreadMessages
}

interface TurnRow {
  id: string
  user_id: string
  model: string | null
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  started_at: string
  ended_at: string
  thread_id: string | null
}

const toTurn = (row: TurnRow): TurnRecord => ({
  id: row.id,
  userId: row.user_id,
  model: row.model,
  inputTokens: row.input_tokens,
  outputTokens: row.output_tokens,
  cacheReadTokens: row.cache_read_tokens,
  cacheWriteTokens: row.cache_write_tokens,
  startedAt: row.started_at,
  endedAt: row.ended_at,
  threadId: row.thread_id,
})

interface ThreadRow {
  id: string
  user_id: string
  title: string | null
  created_at: string
  updated_at: string
  cli_sign_in: SignInId | null
  cli_session_id: string | null
  cli_instructions_hash: string | null
}

function cliSessionColumns(row: ThreadRow): CliSession | null {
  if (row.cli_sign_in === null || row.cli_session_id === null) return null
  return { signIn: row.cli_sign_in, id: row.cli_session_id, instructionsHash: row.cli_instructions_hash }
}

const toThread = (row: ThreadRow): ThreadRecord => ({
  id: row.id,
  userId: row.user_id,
  title: row.title,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  cliSession: cliSessionColumns(row),
})

const THREAD_COLUMNS =
  'id, user_id, title, created_at, updated_at, cli_sign_in, cli_session_id, cli_instructions_hash'

export class ChatStore {
  constructor(private readonly db: Sqlite) {}

  recordTurn(turn: TurnRecord, valueChanges: unknown): void {
    this.db
      .query(
        `insert into turns
           (id, user_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
            started_at, ended_at, thread_id, value_changes)
         values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        turn.id,
        turn.userId,
        turn.model,
        turn.inputTokens,
        turn.outputTokens,
        turn.cacheReadTokens,
        turn.cacheWriteTokens,
        turn.startedAt,
        turn.endedAt,
        turn.threadId,
        valueChanges === null ? null : JSON.stringify(valueChanges),
      )
  }

  turns(limit: number): TurnRecord[] {
    const rows = this.db
      .query<TurnRow, [number]>(
        `select id, user_id, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           started_at, ended_at, thread_id
         from turns order by ended_at desc limit ?`,
      )
      .all(limit)
    return rows.map(toTurn)
  }

  turnValueChanges(turnId: string): unknown {
    const row = this.db
      .query<{ value_changes: string | null }, [string]>('select value_changes from turns where id = ?')
      .get(turnId)
    if (!row || row.value_changes === null) return null
    return JSON.parse(row.value_changes) as unknown
  }

  threads(userId: string, limit: number): ThreadRecord[] {
    const rows = this.db
      .query<ThreadRow, [string, number]>(
        `select ${THREAD_COLUMNS} from threads where user_id = ? order by updated_at desc limit ?`,
      )
      .all(userId, limit)
    return rows.map(toThread)
  }

  threadRecord(id: string): ThreadRecord | undefined {
    const row = this.db
      .query<ThreadRow, [string]>(`select ${THREAD_COLUMNS} from threads where id = ?`)
      .get(id)
    return row ? toThread(row) : undefined
  }

  thread(id: string): StoredThread | undefined {
    const row = this.db
      .query<ThreadRow & { messages: string | null }, [string]>(
        `select ${THREAD_COLUMNS}, m.messages from threads t left join thread_messages m on m.thread_id = t.id
         where t.id = ?`,
      )
      .get(id)
    if (!row) return undefined
    const messages = row.messages === null ? [] : (JSON.parse(row.messages) as ThreadMessages)
    return { ...toThread(row), messages }
  }

  createThread(thread: ThreadRecord): void {
    this.db
      .query(`insert into threads (${THREAD_COLUMNS}) values (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(
        thread.id,
        thread.userId,
        thread.title,
        thread.createdAt,
        thread.updatedAt,
        thread.cliSession?.signIn ?? null,
        thread.cliSession?.id ?? null,
        thread.cliSession?.instructionsHash ?? null,
      )
  }

  saveThread(thread: ThreadRecord, messages: ThreadMessages): boolean {
    return this.db.transaction(() => {
      const matched = this.db
        .query(
          `update threads set title = ?, updated_at = ?, cli_sign_in = ?, cli_session_id = ?, cli_instructions_hash = ?
           where id = ? and user_id = ?`,
        )
        .run(
          thread.title,
          thread.updatedAt,
          thread.cliSession?.signIn ?? null,
          thread.cliSession?.id ?? null,
          thread.cliSession?.instructionsHash ?? null,
          thread.id,
          thread.userId,
        ).changes
      if (matched === 0) return false
      this.db
        .query(
          `insert into thread_messages (thread_id, messages) values (?, ?)
           on conflict (thread_id) do update set messages = excluded.messages`,
        )
        .run(thread.id, JSON.stringify(messages))
      return true
    })()
  }

  deleteThread(id: string, userId: string): boolean {
    return this.db.transaction(() => {
      const matched = this.db
        .query('delete from threads where id = ? and user_id = ?')
        .run(id, userId).changes
      if (matched === 0) return false
      this.db.query('delete from thread_messages where thread_id = ?').run(id)
      return true
    })()
  }

  forgetEmptyThread(id: string): void {
    this.db
      .query(
        'delete from threads where id = ? and not exists (select 1 from thread_messages where thread_id = ?)',
      )
      .run(id, id)
  }
}
