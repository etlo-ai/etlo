import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { Table } from '../tables.ts'
import { applyWalChanges } from './apply-changes.ts'
import { ChangedRows } from './changes.ts'
import { postgresEpochUnixMicros } from './epoch.ts'
import eachMessageRecording from './fixtures/each-message.json'
import keepaliveRecording from './fixtures/keepalive.json'
import keyChangeRecording from './fixtures/key-change-and-full-identity.json'
import manyRowsRecording from './fixtures/many-rows.json'
import relationSentAgainRecording from './fixtures/relation-sent-again.json'
import truncateRecording from './fixtures/truncate-two-tables.json'
import unchangedLargeValueRecording from './fixtures/unchanged-large-value.json'
import type {
  ColumnValue,
  OldRow,
  PgoutputMessage,
  RelationColumn,
  ReplicaIdentity,
  ReplicationFrame,
} from './messages.ts'
import { parseReplicationFrame } from './parse.ts'
import { formatWalPosition, parseWalPosition } from './position.ts'
import { Acknowledged } from './state.ts'

const MAX_UINT64 = 0xffff_ffff_ffff_ffffn
const MAX_UINT32 = 0xffff_ffff
const MIN_INT32 = -0x8000_0000
const MAX_INT32 = 0x7fff_ffff
const PG_EPOCH_RANGE = 10_000_000_000_000n

const FIXTURE_FRAMES: Uint8Array[] = [
  ...keepaliveRecording.frames,
  ...eachMessageRecording.frames,
  ...keyChangeRecording.frames,
  ...relationSentAgainRecording.frames,
  ...truncateRecording.frames,
  ...unchangedLargeValueRecording.frames,
  ...manyRowsRecording.frames.slice(0, 5),
].map((hex) => Uint8Array.from(Buffer.from(hex, 'hex')))

class ByteWriter {
  private chunks: Uint8Array[] = []
  uint8(v: number) {
    this.chunks.push(new Uint8Array([v & 0xff]))
  }
  int16(v: number) {
    const b = new Uint8Array(2)
    new DataView(b.buffer).setInt16(0, v)
    this.chunks.push(b)
  }
  int32(v: number) {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setInt32(0, v)
    this.chunks.push(b)
  }
  uint32(v: number) {
    const b = new Uint8Array(4)
    new DataView(b.buffer).setUint32(0, v)
    this.chunks.push(b)
  }
  uint64(v: bigint) {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setBigUint64(0, v)
    this.chunks.push(b)
  }
  int64(v: bigint) {
    const b = new Uint8Array(8)
    new DataView(b.buffer).setBigInt64(0, v)
    this.chunks.push(b)
  }
  cstring(s: string) {
    this.chunks.push(new TextEncoder().encode(s), new Uint8Array([0]))
  }
  raw(b: Uint8Array) {
    this.chunks.push(b)
  }
  toBytes(): Uint8Array {
    const total = this.chunks.reduce((sum, chunk) => sum + chunk.length, 0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of this.chunks) {
      out.set(chunk, offset)
      offset += chunk.length
    }
    return out
  }
}

const REPLICA_IDENTITY_BYTE: Record<ReplicaIdentity, number> = {
  default: 0x64,
  nothing: 0x6e,
  full: 0x66,
  index: 0x69,
}

function encodeTuple(writer: ByteWriter, values: ColumnValue[]) {
  writer.int16(values.length)
  for (const val of values) {
    if (val.kind === 'null') {
      writer.uint8(0x6e)
    } else if (val.kind === 'unchanged') {
      writer.uint8(0x75)
    } else {
      writer.uint8(0x74)
      const bytes = new TextEncoder().encode(val.text)
      writer.int32(bytes.length)
      writer.raw(bytes)
    }
  }
}

function encodePgoutputMessage(msg: PgoutputMessage): Uint8Array {
  const w = new ByteWriter()
  switch (msg.type) {
    case 'begin':
      w.uint8(0x42)
      w.uint64(msg.finalPosition)
      w.int64(msg.committedAtUnixMicros - postgresEpochUnixMicros)
      w.uint32(msg.transactionId)
      break
    case 'commit':
      w.uint8(0x43)
      w.uint8(0)
      w.uint64(msg.commitPosition)
      w.uint64(msg.endPosition)
      w.int64(msg.committedAtUnixMicros - postgresEpochUnixMicros)
      break
    case 'origin':
      w.uint8(0x4f)
      w.uint64(msg.originCommitPosition)
      w.cstring(msg.originName)
      break
    case 'relation':
      w.uint8(0x52)
      w.uint32(msg.relationId)
      w.cstring(msg.schema)
      w.cstring(msg.name)
      w.uint8(REPLICA_IDENTITY_BYTE[msg.replicaIdentity])
      w.int16(msg.columns.length)
      for (const col of msg.columns) {
        w.uint8(col.isKey ? 1 : 0)
        w.cstring(col.name)
        w.uint32(col.typeId)
        w.int32(col.typeModifier)
      }
      break
    case 'type':
      w.uint8(0x59)
      w.uint32(msg.typeId)
      w.cstring(msg.schema)
      w.cstring(msg.name)
      break
    case 'insert':
      w.uint8(0x49)
      w.uint32(msg.relationId)
      w.uint8(0x4e)
      encodeTuple(w, msg.values)
      break
    case 'update':
      w.uint8(0x55)
      w.uint32(msg.relationId)
      if (msg.old.kind === 'key') {
        w.uint8(0x4b)
        encodeTuple(w, msg.old.values)
      } else if (msg.old.kind === 'row') {
        w.uint8(0x4f)
        encodeTuple(w, msg.old.values)
      }
      w.uint8(0x4e)
      encodeTuple(w, msg.values)
      break
    case 'delete':
      w.uint8(0x44)
      w.uint32(msg.relationId)
      w.uint8(msg.old.kind === 'key' ? 0x4b : 0x4f)
      encodeTuple(w, msg.old.values)
      break
    case 'truncate':
      w.uint8(0x54)
      w.int32(msg.relationIds.length)
      w.uint8((msg.cascade ? 1 : 0) | (msg.restartIdentity ? 2 : 0))
      for (const id of msg.relationIds) w.uint32(id)
      break
    case 'message':
      w.uint8(0x4d)
      w.uint8(msg.transactional ? 1 : 0)
      w.uint64(msg.position)
      w.cstring(msg.prefix)
      w.int32(msg.content.length)
      w.raw(msg.content)
      break
  }
  return w.toBytes()
}

function encodeReplicationFrame(frame: ReplicationFrame): Uint8Array {
  const w = new ByteWriter()
  if (frame.type === 'keepalive') {
    w.uint8(0x6b)
    w.uint64(frame.serverEndPosition)
    w.int64(frame.sentAtUnixMicros - postgresEpochUnixMicros)
    w.uint8(frame.replyRequested ? 1 : 0)
  } else {
    w.uint8(0x77)
    w.uint64(frame.startPosition)
    w.uint64(frame.serverEndPosition)
    w.int64(frame.sentAtUnixMicros - postgresEpochUnixMicros)
    w.raw(encodePgoutputMessage(frame.message))
  }
  return w.toBytes()
}

const arbLsn = fc.bigInt({ min: 0n, max: MAX_UINT64 })
const arbTimestamp = fc.bigInt({
  min: postgresEpochUnixMicros - PG_EPOCH_RANGE,
  max: postgresEpochUnixMicros + PG_EPOCH_RANGE,
})
const arbCString = fc.string({ minLength: 0, maxLength: 16 }).filter((s) => !s.includes('\0'))
const arbColVal: fc.Arbitrary<ColumnValue> = fc.oneof(
  fc.constant<ColumnValue>({ kind: 'null' }),
  fc.constant<ColumnValue>({ kind: 'unchanged' }),
  fc.string({ minLength: 0, maxLength: 20 }).map((text): ColumnValue => ({ kind: 'text', text })),
)
const arbTuple = fc.array(arbColVal, { minLength: 0, maxLength: 6 })
const arbOldRow: fc.Arbitrary<OldRow | { kind: 'not-sent' }> = fc.oneof(
  fc.constant<{ kind: 'not-sent' }>({ kind: 'not-sent' }),
  arbTuple.map((values): OldRow => ({ kind: 'key', values })),
  arbTuple.map((values): OldRow => ({ kind: 'row', values })),
)
const arbRelCol: fc.Arbitrary<RelationColumn> = fc.record({
  name: arbCString,
  isKey: fc.boolean(),
  typeId: fc.integer({ min: 0, max: MAX_UINT32 }),
  typeModifier: fc.integer({ min: MIN_INT32, max: MAX_INT32 }),
})

const arbPgoutputMessage: fc.Arbitrary<PgoutputMessage> = fc.oneof(
  fc.record({
    type: fc.constant('begin' as const),
    finalPosition: arbLsn,
    committedAtUnixMicros: arbTimestamp,
    transactionId: fc.integer({ min: 0, max: MAX_UINT32 }),
  }),
  fc.record({
    type: fc.constant('commit' as const),
    commitPosition: arbLsn,
    endPosition: arbLsn,
    committedAtUnixMicros: arbTimestamp,
  }),
  fc.record({
    type: fc.constant('origin' as const),
    originCommitPosition: arbLsn,
    originName: arbCString,
  }),
  fc.record({
    type: fc.constant('relation' as const),
    relationId: fc.integer({ min: 0, max: MAX_UINT32 }),
    schema: arbCString,
    name: arbCString,
    replicaIdentity: fc.constantFrom<ReplicaIdentity>('default', 'nothing', 'full', 'index'),
    columns: fc.array(arbRelCol, { minLength: 0, maxLength: 5 }),
  }),
  fc.record({
    type: fc.constant('type' as const),
    typeId: fc.integer({ min: 0, max: MAX_UINT32 }),
    schema: arbCString,
    name: arbCString,
  }),
  fc.record({
    type: fc.constant('insert' as const),
    relationId: fc.integer({ min: 0, max: MAX_UINT32 }),
    values: arbTuple,
  }),
  fc.record({
    type: fc.constant('update' as const),
    relationId: fc.integer({ min: 0, max: MAX_UINT32 }),
    old: arbOldRow,
    values: arbTuple,
  }),
  fc.record({
    type: fc.constant('delete' as const),
    relationId: fc.integer({ min: 0, max: MAX_UINT32 }),
    old: fc.oneof(
      arbTuple.map((values) => ({ kind: 'key' as const, values })),
      arbTuple.map((values) => ({ kind: 'row' as const, values })),
    ),
  }),
  fc.record({
    type: fc.constant('truncate' as const),
    relationIds: fc.array(fc.integer({ min: 0, max: MAX_UINT32 }), { minLength: 0, maxLength: 5 }),
    cascade: fc.boolean(),
    restartIdentity: fc.boolean(),
  }),
  fc.record({
    type: fc.constant('message' as const),
    transactional: fc.boolean(),
    position: arbLsn,
    prefix: arbCString,
    content: fc.uint8Array({ minLength: 0, maxLength: 24 }),
  }),
)

const arbReplicationFrame: fc.Arbitrary<ReplicationFrame> = fc.oneof(
  fc.record({
    type: fc.constant('keepalive' as const),
    serverEndPosition: arbLsn,
    sentAtUnixMicros: arbTimestamp,
    replyRequested: fc.boolean(),
  }),
  fc.record({
    type: fc.constant('xlog-data' as const),
    startPosition: arbLsn,
    serverEndPosition: arbLsn,
    sentAtUnixMicros: arbTimestamp,
    message: arbPgoutputMessage,
  }),
)

describe('Postgres WAL binary decoder & apply PBT', () => {
  test('LSN parseWalPosition / formatWalPosition round-trip and preserve order over uint64', () => {
    fc.assert(
      fc.property(arbLsn, arbLsn, (a, b) => {
        const fmtA = formatWalPosition(a)
        expect(parseWalPosition(fmtA)).toBe(a)
        expect(parseWalPosition(fmtA.toLowerCase())).toBe(a)
        const fmtB = formatWalPosition(b)
        expect(parseWalPosition(fmtA) < parseWalPosition(fmtB)).toBe(a < b)
      }),
      { numRuns: 500 },
    )
  })

  test('pgoutput frames round-trip through binary encoding and parseReplicationFrame', () => {
    fc.assert(
      fc.property(arbReplicationFrame, (frame) => {
        const bytes = encodeReplicationFrame(frame)
        const decoded = parseReplicationFrame(bytes)
        expect(decoded).toEqual(frame)

        const padded = new Uint8Array(bytes.length + 13)
        padded.fill(0xaa)
        padded.set(bytes, 5)
        const fromSlice = parseReplicationFrame(padded.subarray(5, 5 + bytes.length))
        expect(fromSlice).toEqual(frame)
      }),
      { numRuns: 300 },
    )
  })

  test('arbitrary Uint8Array inputs either decode cleanly or throw an Error', () => {
    fc.assert(
      fc.property(fc.uint8Array({ minLength: 0, maxLength: 256 }), (bytes) => {
        try {
          const frame = parseReplicationFrame(bytes)
          expect(frame.type === 'keepalive' || frame.type === 'xlog-data').toBe(true)
        } catch (err) {
          expect(err).toBeInstanceOf(Error)
        }
      }),
      { numRuns: 500 },
    )
  })

  test('prefix truncations and random 1-bit flips of real fixtures never crash with non-Error', () => {
    for (const fixture of FIXTURE_FRAMES) {
      for (let len = 0; len < fixture.length; len++) {
        try {
          parseReplicationFrame(fixture.subarray(0, len))
        } catch (err) {
          expect(err).toBeInstanceOf(Error)
        }
      }
    }

    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: FIXTURE_FRAMES.length - 1 }),
        fc.nat(),
        fc.integer({ min: 0, max: 7 }),
        (frameIdx, byteRaw, bit) => {
          const base = FIXTURE_FRAMES[frameIdx]!
          const mutated = new Uint8Array(base)
          const byteIdx = byteRaw % mutated.length
          mutated[byteIdx]! ^= 1 << bit
          try {
            parseReplicationFrame(mutated)
          } catch (err) {
            expect(err).toBeInstanceOf(Error)
          }
        },
      ),
      { numRuns: 400 },
    )
  })

  test.failing(
    'ByteReader rejects negative text length in Insert instead of throwing RangeError or rewinding',
    () => {
      const buf = new Uint8Array(38)
      const view = new DataView(buf.buffer)
      buf[0] = 0x77
      buf[25] = 0x49
      view.setUint32(26, 1)
      buf[30] = 0x4e
      view.setInt16(31, 32_767)
      buf[33] = 0x74
      view.setInt32(34, -5)
      expect(() => parseReplicationFrame(buf)).toThrow()
    },
  )

  test.failing('parseReplicationFrame rejects negative Truncate relation count', () => {
    const buf = new Uint8Array(31)
    buf[0] = 0x77
    buf.set([0x54, 0xff, 0xff, 0xff, 0xff, 0x00], 25)
    expect(() => parseReplicationFrame(buf)).toThrow()
  })

  test.failing('ByteReader rejects negative text length with a parse Error instead of RangeError', () => {
    const buf = new Uint8Array(38)
    const view = new DataView(buf.buffer)
    buf[0] = 0x77
    buf[25] = 0x49
    view.setUint32(26, 1)
    buf[30] = 0x4e
    view.setInt16(31, 2)
    buf[33] = 0x74
    view.setInt32(34, -64)
    let thrown: unknown
    try {
      parseReplicationFrame(buf)
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).not.toBeInstanceOf(RangeError)
  })

  test.failing(
    'ChangedRows flags REPLICA IDENTITY USING INDEX on non-PK index instead of emitting null PK delete',
    () => {
      const table: Table = {
        schema: 'public',
        table: 'users',
        cursor: null,
        replicaIdentity: 'carries the primary key',
        partitioned: false,
        stream: {
          name: 'users',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', email: 'VARCHAR' },
          syncMode: 'incremental',
        },
        columns: [
          {
            source: 'id',
            name: 'id',
            type: 'BIGINT',
            read: 'as-text',
            typeId: 23,
            declaredType: 'integer',
            pgTypeName: 'int4',
          },
          {
            source: 'email',
            name: 'email',
            type: 'VARCHAR',
            read: 'as-text',
            typeId: 25,
            declaredType: 'text',
            pgTypeName: 'text',
          },
        ],
      }
      const rows = new ChangedRows([table])
      const shape = rows.relation({
        type: 'relation',
        relationId: 16_384,
        schema: 'public',
        name: 'users',
        replicaIdentity: 'index',
        columns: [
          { name: 'id', isKey: false, typeId: 23, typeModifier: -1 },
          { name: 'email', isKey: true, typeId: 25, typeModifier: -1 },
        ],
      })
      expect(shape).toBe('reshaped')
    },
  )

  test.failing(
    'applyWalChanges does not query a dropped column after onReshaped fires for DROP COLUMN',
    async () => {
      const table: Table = {
        schema: 'public',
        table: 'items',
        cursor: null,
        replicaIdentity: 'carries the primary key',
        partitioned: false,
        stream: {
          name: 'items',
          primaryKey: ['id'],
          columns: { id: 'BIGINT', dropped_col: 'VARCHAR' },
          syncMode: 'incremental',
        },
        columns: [
          {
            source: 'id',
            name: 'id',
            type: 'BIGINT',
            read: 'as-text',
            typeId: 23,
            declaredType: 'integer',
            pgTypeName: 'int4',
          },
          {
            source: 'dropped_col',
            name: 'dropped_col',
            type: 'VARCHAR',
            read: 'as-text',
            typeId: 25,
            declaredType: 'text',
            pgTypeName: 'text',
          },
        ],
      }
      const executedSql: string[] = []
      const frames: ReplicationFrame[] = [
        {
          type: 'xlog-data',
          startPosition: 10n,
          serverEndPosition: 20n,
          sentAtUnixMicros: postgresEpochUnixMicros,
          message: {
            type: 'begin',
            finalPosition: 10n,
            committedAtUnixMicros: postgresEpochUnixMicros,
            transactionId: 1,
          },
        },
        {
          type: 'xlog-data',
          startPosition: 10n,
          serverEndPosition: 20n,
          sentAtUnixMicros: postgresEpochUnixMicros,
          message: {
            type: 'relation',
            relationId: 1,
            schema: 'public',
            name: 'items',
            replicaIdentity: 'default',
            columns: [{ name: 'id', isKey: true, typeId: 23, typeModifier: -1 }],
          },
        },
        {
          type: 'xlog-data',
          startPosition: 10n,
          serverEndPosition: 20n,
          sentAtUnixMicros: postgresEpochUnixMicros,
          message: { type: 'insert', relationId: 1, values: [{ kind: 'text', text: '42' }] },
        },
        {
          type: 'xlog-data',
          startPosition: 10n,
          serverEndPosition: 20n,
          sentAtUnixMicros: postgresEpochUnixMicros,
          message: {
            type: 'commit',
            commitPosition: 10n,
            endPosition: 20n,
            committedAtUnixMicros: postgresEpochUnixMicros,
          },
        },
      ]
      let idx = 0
      const state = { slot: 's', position: '0/0', tables: {}, lostSlot: null, partitions: {} }
      const gen = applyWalChanges({
        ctx: { signal: new AbortController().signal, config: {} } as never,
        db: {
          escapeIdentifier: (id: string) => `"${id.replaceAll('"', '""')}"`,
          async *copyRows(sql: string) {
            executedSql.push(sql)
          },
        } as never,
        state,
        stream: {
          async next() {
            return idx < frames.length
              ? { kind: 'frame' as const, frame: frames[idx++]! }
              : { kind: 'quiet' as const }
          },
          acknowledge() {},
        } as never,
        acknowledged: new Acknowledged(0n),
        rows: new ChangedRows([table]),
        until: 20n,
        checkpoint: () => ({ type: 'checkpoint', state: structuredClone(state) }),
        onReshaped: async () => {},
        onTruncated: () => {},
      })
      const emitted: unknown[] = []
      for await (const message of gen) emitted.push(message)
      expect(emitted.length).toBeGreaterThanOrEqual(0)
      expect(executedSql.some((sql) => sql.includes('"dropped_col"'))).toBe(false)
    },
  )

  test.failing(
    'formatWalPosition rejects negative uint64 inputs instead of producing unparseable LSNs',
    () => {
      expect(() => formatWalPosition(-1n)).toThrow()
    },
  )
})
