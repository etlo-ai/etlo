import type { ConnectorContext, SourceReadMessage } from '@etlo/connector-sdk'
import type { Database } from '../database.ts'
import type { Table } from '../tables.ts'
import type { ChangedRecord, ChangedRows } from './changes.ts'
import type { PgoutputMessage } from './messages.ts'
import { formatWalPosition, parseWalPosition, type WalPosition } from './position.ts'
import { replicatedRecordMessages } from './replicated-records.ts'
import type { Acknowledged, FollowedState } from './state.ts'
import type { ReplicationStream } from './stream.ts'

const QUIET_MS = 500
const RECORDS_PER_MESSAGE = 1_000
const RECORDS_PER_CHECKPOINT = 50_000
const CHECKPOINT_EVERY_MS = 5_000
const WAIT_ALLOWANCE_MS = 30_000

interface AppliedProgress {
  batch: ChangedRecord[]
  inTransaction: boolean
  skipping: boolean
  caughtUp: WalPosition
  sinceCheckpoint: number
  checkpointedAt: number
}

export interface ApplyWalInput {
  ctx: ConnectorContext
  db: Database
  state: FollowedState
  stream: ReplicationStream
  acknowledged: Acknowledged
  rows: ChangedRows
  until: WalPosition
  checkpoint: () => SourceReadMessage
  onReshaped: (table: Table | null) => Promise<void>
  onTruncated: (tables: (Table | null)[]) => void
}

async function* applyCommit(
  input: ApplyWalInput,
  endPosition: WalPosition,
  progress: AppliedProgress,
): AsyncGenerator<SourceReadMessage, WalPosition | null> {
  progress.inTransaction = false
  if (endPosition > progress.caughtUp) progress.caughtUp = endPosition
  if (progress.skipping) return null
  progress.sinceCheckpoint += progress.batch.length
  yield* replicatedRecordMessages(input.db, progress.batch)
  progress.batch = []
  input.state.position = formatWalPosition(endPosition)
  const due =
    progress.sinceCheckpoint >= RECORDS_PER_CHECKPOINT ||
    performance.now() - progress.checkpointedAt >= CHECKPOINT_EVERY_MS
  if (due) {
    yield input.checkpoint()
    progress.sinceCheckpoint = 0
    progress.checkpointedAt = performance.now()
  }
  return endPosition >= input.until ? endPosition : null
}

async function* applyMessage(
  input: ApplyWalInput,
  message: PgoutputMessage,
  progress: AppliedProgress,
): AsyncGenerator<SourceReadMessage, WalPosition | null> {
  switch (message.type) {
    case 'begin':
      progress.inTransaction = true
      progress.skipping = message.finalPosition < parseWalPosition(input.state.position)
      return null
    case 'relation':
      if (input.rows.relation(message) === 'reshaped') {
        await input.onReshaped(input.rows.tableOf(message.relationId))
      }
      return null
    case 'insert':
    case 'update':
    case 'delete': {
      if (progress.skipping) return null
      for (const change of input.rows.changesOf(message)) progress.batch.push(change)
      if (progress.batch.length >= RECORDS_PER_MESSAGE) {
        yield* replicatedRecordMessages(input.db, progress.batch)
        progress.batch = []
      }
      return null
    }
    case 'truncate':
      if (!progress.skipping) input.onTruncated(message.relationIds.map((id) => input.rows.tableOf(id)))
      return null
    case 'commit':
      return yield* applyCommit(input, message.endPosition, progress)
    case 'origin':
    case 'type':
    case 'message':
      return null
  }
}

export async function* applyWalChanges(input: ApplyWalInput): AsyncGenerator<SourceReadMessage, WalPosition> {
  const { ctx, stream, acknowledged, until } = input
  const progress: AppliedProgress = {
    batch: [],
    inTransaction: false,
    skipping: false,
    caughtUp: acknowledged.at,
    sinceCheckpoint: 0,
    checkpointedAt: performance.now(),
  }
  for (;;) {
    ctx.signal.throwIfAborted()
    ctx.waitingUntil?.(Date.now() + WAIT_ALLOWANCE_MS)
    const received = await stream.next(QUIET_MS)
    if (received.kind === 'quiet') {
      stream.acknowledge(acknowledged.at, true)
      continue
    }
    const { frame } = received
    if (frame.type === 'keepalive') {
      if (!progress.inTransaction) {
        if (frame.serverEndPosition > progress.caughtUp) progress.caughtUp = frame.serverEndPosition
        if (progress.caughtUp >= until) return progress.caughtUp
      }
      if (frame.replyRequested) stream.acknowledge(acknowledged.at, false)
      continue
    }
    const reached = yield* applyMessage(input, frame.message, progress)
    if (reached !== null) return reached
  }
}
