import { ByteReader } from './byte-reader.ts'
import type {
  ColumnValue,
  OldRow,
  PgoutputMessage,
  RelationColumn,
  ReplicaIdentity,
  ReplicationFrame,
  UpdateMessage,
} from './messages.ts'

const frameType = { xLogData: 0x77, keepalive: 0x6b } as const

const messageType = {
  begin: 0x42,
  commit: 0x43,
  origin: 0x4f,
  relation: 0x52,
  type: 0x59,
  insert: 0x49,
  update: 0x55,
  delete: 0x44,
  truncate: 0x54,
  message: 0x4d,
} as const

const tupleMarker = { newRow: 0x4e, key: 0x4b, oldRow: 0x4f } as const

const valueKind = { null: 0x6e, unchanged: 0x75, text: 0x74 } as const

const replicaIdentities: Record<number, ReplicaIdentity> = {
  0x64: 'default',
  0x6e: 'nothing',
  0x66: 'full',
  0x69: 'index',
}

const reservedCommitFlagsBytes = 1
const keyColumnFlag = 0b1
const transactionalMessageFlag = 0b1
const truncateFlag = { cascade: 0b1, restartIdentity: 0b10 } as const

const NULL_VALUE: ColumnValue = { kind: 'null' }
const UNCHANGED_VALUE: ColumnValue = { kind: 'unchanged' }

export function parseReplicationFrame(bytes: Uint8Array): ReplicationFrame {
  const reader = new ByteReader(bytes, 'replication frame')
  const type = reader.uint8()
  switch (type) {
    case frameType.xLogData:
      return {
        type: 'xlog-data',
        startPosition: reader.position(),
        serverEndPosition: reader.position(),
        sentAtUnixMicros: reader.timestampUnixMicros(),
        message: parsePgoutputMessage(reader.restView()),
      }
    case frameType.keepalive:
      return {
        type: 'keepalive',
        serverEndPosition: reader.position(),
        sentAtUnixMicros: reader.timestampUnixMicros(),
        replyRequested: reader.uint8() === 1,
      }
    default:
      throw new Error(
        `A replication frame of type ${describeTypeByte(type)} isn't one Etlo reads: the server sends XLogData ('w') and keepalives ('k') on a logical replication stream.`,
      )
  }
}

function parsePgoutputMessage(bytes: Uint8Array): PgoutputMessage {
  const reader = new ByteReader(bytes, 'pgoutput message')
  const type = reader.uint8()
  switch (type) {
    case messageType.begin:
      return {
        type: 'begin',
        finalPosition: reader.position(),
        committedAtUnixMicros: reader.timestampUnixMicros(),
        transactionId: reader.uint32(),
      }
    case messageType.commit:
      reader.skip(reservedCommitFlagsBytes)
      return {
        type: 'commit',
        commitPosition: reader.position(),
        endPosition: reader.position(),
        committedAtUnixMicros: reader.timestampUnixMicros(),
      }
    case messageType.origin:
      return { type: 'origin', originCommitPosition: reader.position(), originName: reader.string() }
    case messageType.relation:
      return {
        type: 'relation',
        relationId: reader.uint32(),
        schema: reader.string(),
        name: reader.string(),
        replicaIdentity: readReplicaIdentity(reader),
        columns: Array.from({ length: reader.int16() }, () => readRelationColumn(reader)),
      }
    case messageType.type:
      return { type: 'type', typeId: reader.uint32(), schema: reader.string(), name: reader.string() }
    case messageType.insert: {
      const relationId = reader.uint32()
      expectMarker(reader, tupleMarker.newRow)
      return { type: 'insert', relationId, values: readTuple(reader) }
    }
    case messageType.update:
      return readUpdate(reader)
    case messageType.delete:
      return { type: 'delete', relationId: reader.uint32(), old: readOldRow(reader, reader.uint8()) }
    case messageType.truncate: {
      const relationCount = reader.int32()
      const flags = reader.uint8()
      return {
        type: 'truncate',
        relationIds: Array.from({ length: relationCount }, () => reader.uint32()),
        cascade: (flags & truncateFlag.cascade) !== 0,
        restartIdentity: (flags & truncateFlag.restartIdentity) !== 0,
      }
    }
    case messageType.message: {
      const flags = reader.uint8()
      const position = reader.position()
      const prefix = reader.string()
      return {
        type: 'message',
        transactional: (flags & transactionalMessageFlag) !== 0,
        position,
        prefix,
        content: reader.bytesOf(reader.int32()),
      }
    }
    default:
      throw new Error(
        `A pgoutput message of type ${describeTypeByte(type)} isn't in protocol version 1, which is the one Etlo reads: start replication with proto_version '1' and without streaming.`,
      )
  }
}

function readReplicaIdentity(reader: ByteReader): ReplicaIdentity {
  const code = reader.uint8()
  const identity = replicaIdentities[code]
  if (!identity) {
    throw new Error(
      `A relation names a replica identity ${describeTypeByte(code)} that Postgres doesn't have.`,
    )
  }
  return identity
}

function readRelationColumn(reader: ByteReader): RelationColumn {
  const flags = reader.uint8()
  return {
    name: reader.string(),
    isKey: (flags & keyColumnFlag) !== 0,
    typeId: reader.uint32(),
    typeModifier: reader.int32(),
  }
}

function readUpdate(reader: ByteReader): UpdateMessage {
  const relationId = reader.uint32()
  const marker = reader.uint8()
  if (marker === tupleMarker.newRow) {
    return { type: 'update', relationId, old: { kind: 'not-sent' }, values: readTuple(reader) }
  }
  const old = readOldRow(reader, marker)
  expectMarker(reader, tupleMarker.newRow)
  return { type: 'update', relationId, old, values: readTuple(reader) }
}

function readOldRow(reader: ByteReader, marker: number): OldRow {
  switch (marker) {
    case tupleMarker.key:
      return { kind: 'key', values: readTuple(reader) }
    case tupleMarker.oldRow:
      return { kind: 'row', values: readTuple(reader) }
    default:
      throw new Error(
        `A change carries a row marked ${describeTypeByte(marker)}, where pgoutput sends 'K' or 'O'.`,
      )
  }
}

function expectMarker(reader: ByteReader, expected: number) {
  const marker = reader.uint8()
  if (marker !== expected) {
    throw new Error(
      `A change carries a row marked ${describeTypeByte(marker)}, where pgoutput sends ${describeTypeByte(expected)}.`,
    )
  }
}

function readTuple(reader: ByteReader): ColumnValue[] {
  const count = reader.int16()
  const values: ColumnValue[] = []
  for (let i = 0; i < count; i++) values.push(readColumnValue(reader))
  return values
}

function readColumnValue(reader: ByteReader): ColumnValue {
  const kind = reader.uint8()
  switch (kind) {
    case valueKind.null:
      return NULL_VALUE
    case valueKind.unchanged:
      return UNCHANGED_VALUE
    case valueKind.text:
      return { kind: 'text', text: reader.text(reader.int32()) }
    default:
      throw new Error(
        `A column value of kind ${describeTypeByte(kind)} isn't one Etlo reads: start replication without the binary option, so every value comes as text.`,
      )
  }
}

function describeTypeByte(type: number) {
  return `'${String.fromCharCode(type)}' (0x${type.toString(16).padStart(2, '0')})`
}
