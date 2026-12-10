import type { WalPosition } from './position.ts'

export type ReplicationFrame = XLogData | PrimaryKeepalive

interface XLogData {
  type: 'xlog-data'
  startPosition: WalPosition
  serverEndPosition: WalPosition
  sentAtUnixMicros: bigint
  message: PgoutputMessage
}

export interface PrimaryKeepalive {
  type: 'keepalive'
  serverEndPosition: WalPosition
  sentAtUnixMicros: bigint
  replyRequested: boolean
}

export type PgoutputMessage =
  | BeginMessage
  | CommitMessage
  | OriginMessage
  | RelationMessage
  | TypeMessage
  | InsertMessage
  | UpdateMessage
  | DeleteMessage
  | TruncateMessage
  | LogicalMessage

interface BeginMessage {
  type: 'begin'
  finalPosition: WalPosition
  committedAtUnixMicros: bigint
  transactionId: number
}

export interface CommitMessage {
  type: 'commit'
  commitPosition: WalPosition
  endPosition: WalPosition
  committedAtUnixMicros: bigint
}

interface OriginMessage {
  type: 'origin'
  originCommitPosition: WalPosition
  originName: string
}

export type ReplicaIdentity = 'default' | 'nothing' | 'full' | 'index'

export interface RelationColumn {
  name: string
  isKey: boolean
  typeId: number
  typeModifier: number
}

export interface RelationMessage {
  type: 'relation'
  relationId: number
  schema: string
  name: string
  replicaIdentity: ReplicaIdentity
  columns: RelationColumn[]
}

export interface TypeMessage {
  type: 'type'
  typeId: number
  schema: string
  name: string
}

export type ColumnValue = { kind: 'null' } | { kind: 'unchanged' } | { kind: 'text'; text: string }

export type OldRow = { kind: 'key'; values: ColumnValue[] } | { kind: 'row'; values: ColumnValue[] }

interface InsertMessage {
  type: 'insert'
  relationId: number
  values: ColumnValue[]
}

export interface UpdateMessage {
  type: 'update'
  relationId: number
  old: OldRow | { kind: 'not-sent' }
  values: ColumnValue[]
}

interface DeleteMessage {
  type: 'delete'
  relationId: number
  old: OldRow
}

interface TruncateMessage {
  type: 'truncate'
  relationIds: number[]
  cascade: boolean
  restartIdentity: boolean
}

interface LogicalMessage {
  type: 'message'
  transactional: boolean
  position: WalPosition
  prefix: string
  content: Uint8Array
}
