import { expect, test } from 'bun:test'
import keepaliveRecording from './fixtures/keepalive.json'
import eachMessageRecording from './fixtures/each-message.json'
import manyRowsRecording from './fixtures/many-rows.json'
import relationSentAgainRecording from './fixtures/relation-sent-again.json'
import truncateRecording from './fixtures/truncate-two-tables.json'
import keyChangeRecording from './fixtures/key-change-and-full-identity.json'
import unchangedLargeValueRecording from './fixtures/unchanged-large-value.json'
import type {
  ColumnValue,
  CommitMessage,
  PgoutputMessage,
  PrimaryKeepalive,
  RelationMessage,
  ReplicationFrame,
  TypeMessage,
} from './messages.ts'
import { ByteReader } from './byte-reader.ts'
import { parseReplicationFrame } from './parse.ts'
import { formatWalPosition, parseWalPosition } from './position.ts'
import { encodeStandbyStatus } from './status.ts'

function parseRecording(recording: { frames: string[] }): ReplicationFrame[] {
  return recording.frames.map((frame) => parseReplicationFrame(Buffer.from(frame, 'hex')))
}

function keepalives(frames: ReplicationFrame[]) {
  return frames.filter((frame): frame is PrimaryKeepalive => frame.type === 'keepalive')
}

test('a keepalive carries the server’s position and whether it asks for a reply', () => {
  const frames = keepalives(parseRecording(keepaliveRecording))

  const asked = frames.at(-1)!
  expect(frames.length).toBeGreaterThan(1)
  expect(frames.map((frame) => frame.replyRequested)).toEqual([...frames.slice(1).map(() => false), true])
  expect(formatWalPosition(asked.serverEndPosition)).toBe(
    keepaliveRecording.acknowledgement.slotConfirmedFlush,
  )
})

test('a keepalive’s time is read in Postgres’ epoch', () => {
  const [first] = keepalives(parseRecording(keepaliveRecording))
  const sentAtUnixMs = Number(first!.sentAtUnixMicros / 1000n)

  expect(Math.abs(sentAtUnixMs - keepaliveRecording.recordedAtUnixMs)).toBeLessThan(60_000)
})

test('the status message the server accepted is the one the writer writes today', () => {
  const { acknowledgement } = keepaliveRecording
  const asked = keepalives(parseRecording(keepaliveRecording)).at(-1)!
  const status = encodeStandbyStatus({
    writtenPosition: asked.serverEndPosition,
    flushedPosition: asked.serverEndPosition,
    appliedPosition: asked.serverEndPosition,
    sentAtUnixMicros: BigInt(acknowledgement.sentAtUnixMicros),
    replyRequested: false,
  })

  expect(Buffer.from(status).toString('hex')).toBe(acknowledgement.statusMessage)
})

function messages(frames: ReplicationFrame[]): PgoutputMessage[] {
  return frames.flatMap((frame) => (frame.type === 'xlog-data' ? [frame.message] : []))
}

function text(value: string): ColumnValue {
  return { kind: 'text', text: value }
}

const nullValue: ColumnValue = { kind: 'null' }

test('a recorded stream reads as the statements that wrote it, message by message', () => {
  const read = messages(parseRecording(eachMessageRecording))

  const transactions: PgoutputMessage['type'][][] = [
    ['begin', 'type', 'relation', 'insert', 'commit'],
    ['begin', 'update', 'commit'],
    ['begin', 'delete', 'commit'],
    ['begin', 'message', 'insert', 'commit'],
    ['message'],
    ['begin', 'origin', 'insert', 'commit'],
  ]
  expect(read.map((message) => message.type)).toEqual(transactions.flat())
  const [, mood, people, firstInsert] = read
  expect(mood).toMatchObject({ type: 'type', schema: 'public', name: 'mood' })
  expect(people).toEqual({
    type: 'relation',
    relationId: expect.any(Number),
    schema: 'public',
    name: 'people',
    replicaIdentity: 'default',
    columns: [
      { name: 'id', isKey: true, typeId: 23, typeModifier: -1 },
      { name: 'name', isKey: false, typeId: 25, typeModifier: -1 },
      { name: 'mood', isKey: false, typeId: (mood as TypeMessage).typeId, typeModifier: -1 },
    ],
  })
  const relationId = (people as RelationMessage).relationId
  expect(firstInsert).toEqual({ type: 'insert', relationId, values: [text('1'), text('Ada'), text('happy')] })
  expect(read.filter((message) => message.type === 'update')).toEqual([
    {
      type: 'update',
      relationId,
      old: { kind: 'not-sent' },
      values: [text('1'), text('Ada Lovelace'), text('happy')],
    },
  ])
  expect(read.filter((message) => message.type === 'delete')).toEqual([
    { type: 'delete', relationId, old: { kind: 'key', values: [text('1'), nullValue, nullValue] } },
  ])
  expect(read.filter((message) => message.type === 'insert').at(-1)).toEqual({
    type: 'insert',
    relationId,
    values: [text('3'), text('Edsger'), nullValue],
  })
})

test('a logical message says whether it was sent inside a transaction, and carries its prefix and content', () => {
  const logical = messages(parseRecording(eachMessageRecording)).filter(
    (message) => message.type === 'message',
  )

  expect(
    logical.map(({ transactional, prefix, content }) => ({
      transactional,
      prefix,
      content: Buffer.from(content).toString(),
    })),
  ).toEqual([
    { transactional: true, prefix: 'etlo', content: 'inside' },
    { transactional: false, prefix: 'etlo', content: 'outside' },
  ])
})

test('an origin message names the origin and the position of the commit there', () => {
  const origin = messages(parseRecording(eachMessageRecording)).find((message) => message.type === 'origin')

  expect(origin).toEqual({
    type: 'origin',
    originCommitPosition: parseWalPosition('0/AB'),
    originName: 'etlo-origin',
  })
})

test('a transaction begins with the position it commits at, and commits are ordered by 64-bit positions', () => {
  const read = messages(parseRecording(eachMessageRecording))
  const begins = read.filter((message) => message.type === 'begin')
  const commits = read.filter((message) => message.type === 'commit')

  expect(begins.map((begin) => begin.finalPosition)).toEqual(commits.map((commit) => commit.commitPosition))
  for (const commit of commits) expect(commit.endPosition).toBeGreaterThan(commit.commitPosition)
  const ends = commits.map((commit) => commit.endPosition)
  expect(ends.toSorted((a, b) => (a < b ? -1 : 1))).toEqual(ends)
  expect(typeof ends[0]).toBe('bigint')
})

test('a commit’s time is read in Postgres’ epoch', () => {
  const [commit] = messages(parseRecording(eachMessageRecording)).filter(
    (message) => message.type === 'commit',
  )
  const committedAtUnixMs = Number((commit as CommitMessage).committedAtUnixMicros / 1000n)

  expect(Math.abs(committedAtUnixMs - eachMessageRecording.recordedAtUnixMs)).toBeLessThan(60_000)
})

test('a frame of a type the stream doesn’t send fails with its type byte', () => {
  expect(() => parseReplicationFrame(Buffer.from('7a00', 'hex'))).toThrow("'z' (0x7a)")
})

test('a large value an update left unchanged is marked unchanged, and told apart from a NULL', () => {
  const [update] = messages(parseRecording(unchangedLargeValueRecording)).filter(
    (message) => message.type === 'update',
  )

  expect(update).toMatchObject({
    old: { kind: 'not-sent' },
    values: [text('1'), text('Final'), { kind: 'unchanged' }, nullValue],
  })
})

test('an update carries the old key only when a key column changed, and the whole old row under replica identity FULL', () => {
  const read = messages(parseRecording(keyChangeRecording))
  const [accounts, ledger] = read.filter((message): message is RelationMessage => message.type === 'relation')
  const changes = read.filter((message) => message.type === 'update' || message.type === 'delete')

  expect(ledger?.replicaIdentity).toBe('full')
  expect(changes).toEqual([
    {
      type: 'update',
      relationId: accounts!.relationId,
      old: { kind: 'not-sent' },
      values: [text('1'), text('ada@example.org')],
    },
    {
      type: 'update',
      relationId: accounts!.relationId,
      old: { kind: 'key', values: [text('1'), nullValue] },
      values: [text('2'), text('ada@example.org')],
    },
    {
      type: 'update',
      relationId: ledger!.relationId,
      old: { kind: 'row', values: [text('1'), text('10')] },
      values: [text('1'), text('20')],
    },
    { type: 'delete', relationId: ledger!.relationId, old: { kind: 'row', values: [text('1'), text('20')] } },
    {
      type: 'delete',
      relationId: accounts!.relationId,
      old: { kind: 'key', values: [text('2'), nullValue] },
    },
  ])
})

test('a truncate of two tables names both, after a relation message for each', () => {
  const read = messages(parseRecording(truncateRecording))
  const relations = read.filter((message): message is RelationMessage => message.type === 'relation')

  expect(relations.map((relation) => relation.name).toSorted()).toEqual(['order_lines', 'orders'])
  expect(read.filter((message) => message.type === 'truncate')).toEqual([
    {
      type: 'truncate',
      relationIds: expect.arrayContaining(relations.map((relation) => relation.relationId)),
      cascade: false,
      restartIdentity: true,
    },
  ])
})

test('a relation is sent again with its new column after the column was added', () => {
  const read = messages(parseRecording(relationSentAgainRecording))
  const relations = read.filter((message): message is RelationMessage => message.type === 'relation')

  expect(relations.map((relation) => relation.columns.map((column) => column.name))).toEqual([
    ['id', 'name'],
    ['id', 'name', 'price'],
  ])
  expect(relations[1]?.relationId).toBe(relations[0]!.relationId)
  expect(read.filter((message) => message.type === 'insert').map((insert) => insert.values)).toEqual([
    [text('1'), text('Pen')],
    [text('2'), text('Ink'), text('4.50')],
  ])
})

test('a transaction of many rows reads as one begin, every insert in order, and one commit', () => {
  const read = messages(parseRecording(manyRowsRecording))
  const inserts = read.filter((message) => message.type === 'insert')

  expect(read.filter((message) => message.type === 'begin')).toHaveLength(1)
  expect(read.filter((message) => message.type === 'commit')).toHaveLength(1)
  expect(inserts).toHaveLength(1000)
  expect(inserts.map((insert) => insert.values[0])).toEqual(
    Array.from({ length: 1000 }, (_, index) => text(String(index + 1))),
  )
  expect(inserts.at(-1)?.values[1]).toEqual(text('kind 1000'))
})

function recordedFrameWithMessageType(type: string) {
  const frame = Buffer.from(
    eachMessageRecording.frames.find((hex) => hex.startsWith('77'))!,
    'hex',
  )
  frame[25] = type.charCodeAt(0)
  return frame
}

test('a pgoutput message of a type outside protocol version 1 fails with its type byte', () => {
  expect(() => parseReplicationFrame(recordedFrameWithMessageType('S'))).toThrow("'S' (0x53)")
})

test('a message cut short fails instead of reading past its end', () => {
  const relation = eachMessageRecording.frames.find(
    (hex) => hex.startsWith('77') && hex.slice(50, 52) === '52',
  )!
  const cut = Buffer.from(relation, 'hex').subarray(0, 40)

  expect(() => parseReplicationFrame(cut)).toThrow('ended before all its fields were read')
})

test('ByteReader preserves a leading U+FEFF in both length-prefixed text and null-terminated strings', () => {
  const withBom = '\uFEFFhello'
  const encoded = Buffer.from(withBom, 'utf8')
  const bytes = Buffer.concat([encoded, encoded, Buffer.from([0])])
  const reader = new ByteReader(bytes, 'tuple')

  expect(reader.text(encoded.length)).toBe(withBom)
  expect(reader.string()).toBe(withBom)
})
