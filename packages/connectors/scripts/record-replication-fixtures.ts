import { connect, type Socket } from 'node:net'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { parseWalPosition } from '../src/postgres/replication/position.ts'
import { encodeStandbyStatus } from '../src/postgres/replication/status.ts'

const postgresImage = 'postgres:19.0'

const fixturesDirectory = join(import.meta.dir, '../src/postgres/replication/fixtures')
const recordedBy = 'packages/connectors/scripts/record-replication-fixtures.ts'
const endMarkerPrefix = 'etlo-fixture-end'
const scenarioTimeoutMs = 30_000
const xLogDataHeaderBytes = 25

interface Scenario {
  name: string
  setup: string[]
  publishedTables: string[]
  sessions: string[][]
}

const scenarios: Scenario[] = [
  {
    name: 'each-message',
    setup: [
      "create type mood as enum ('happy', 'sad')",
      'create table people (id int primary key, name text, mood mood)',
      "select pg_replication_origin_create('etlo-origin')",
    ],
    publishedTables: ['people'],
    sessions: [
      ["insert into people values (1, 'Ada', 'happy')"],
      ["update people set name = 'Ada Lovelace' where id = 1"],
      ['delete from people where id = 1'],
      [
        'begin',
        "select pg_logical_emit_message(true, 'etlo', 'inside')",
        "insert into people values (2, 'Grace', 'sad')",
        'commit',
      ],
      ["select pg_logical_emit_message(false, 'etlo', 'outside')"],
      [
        "select pg_replication_origin_session_setup('etlo-origin')",
        'begin',
        "select pg_replication_origin_xact_setup('0/AB', '2026-01-02 03:04:05+00')",
        "insert into people values (3, 'Edsger', null)",
        'commit',
      ],
    ],
  },
  {
    name: 'unchanged-large-value',
    setup: [
      'create table documents (id int primary key, title text, body text, note text)',
      'alter table documents alter column body set storage external',
      "insert into documents values (1, 'Draft', repeat(md5('etlo'), 400), null)",
    ],
    publishedTables: ['documents'],
    sessions: [["update documents set title = 'Final' where id = 1"]],
  },
  {
    name: 'key-change-and-full-identity',
    setup: [
      'create table accounts (id int primary key, email text)',
      "insert into accounts values (1, 'ada@example.com')",
      'create table ledger (id int primary key, amount int)',
      'alter table ledger replica identity full',
      'insert into ledger values (1, 10)',
    ],
    publishedTables: ['accounts', 'ledger'],
    sessions: [
      ["update accounts set email = 'ada@example.org' where id = 1"],
      ['update accounts set id = 2 where id = 1'],
      ['update ledger set amount = 20 where id = 1'],
      ['delete from ledger where id = 1'],
      ['delete from accounts where id = 2'],
    ],
  },
  {
    name: 'truncate-two-tables',
    setup: [
      'create table orders (id int primary key)',
      'create table order_lines (id int primary key, order_id int)',
      'insert into orders values (1)',
      'insert into order_lines values (1, 1)',
    ],
    publishedTables: ['orders', 'order_lines'],
    sessions: [['truncate orders, order_lines restart identity']],
  },
  {
    name: 'relation-sent-again',
    setup: ['create table products (id int primary key, name text)'],
    publishedTables: ['products'],
    sessions: [
      ["insert into products values (1, 'Pen')"],
      ['alter table products add column price numeric'],
      ["insert into products values (2, 'Ink', 4.50)"],
    ],
  },
  {
    name: 'many-rows',
    setup: ['create table events (id int primary key, kind text)'],
    publishedTables: ['events'],
    sessions: [["insert into events select g, 'kind ' || g from generate_series(1, 1000) g"]],
  },
]

function run(command: string[]) {
  const result = Bun.spawnSync(command, { stdout: 'pipe', stderr: 'pipe' })
  if (result.exitCode !== 0) {
    throw new Error(`${command.join(' ')} failed: ${result.stderr.toString()}`)
  }
  return result.stdout.toString().trim()
}

function startServer() {
  const container = run([
    'docker',
    'run',
    '--detach',
    '--rm',
    '--publish',
    '127.0.0.1::5432',
    '--env',
    'POSTGRES_HOST_AUTH_METHOD=trust',
    postgresImage,
    '-c',
    'wal_level=logical',
    '-c',
    'wal_sender_timeout=2s',
  ])
  const port = Number(run(['docker', 'port', container, '5432/tcp']).split(':').at(-1))
  return { container, port }
}

async function waitUntilReady(container: string) {
  const deadline = Date.now() + scenarioTimeoutMs
  while (Date.now() < deadline) {
    const probe = Bun.spawnSync([
      'docker',
      'exec',
      container,
      'psql',
      '-U',
      'postgres',
      '-h',
      '127.0.0.1',
      '-c',
      'select 1',
    ])
    if (probe.exitCode === 0) return
    await Bun.sleep(250)
  }
  throw new Error(`Postgres in ${container} wasn't ready after ${scenarioTimeoutMs} ms.`)
}

function sql(container: string, statements: string[]) {
  const commands = statements.flatMap((statement) => ['-c', statement])
  return run([
    'docker',
    'exec',
    container,
    'psql',
    '-U',
    'postgres',
    '-v',
    'ON_ERROR_STOP=1',
    '-At',
    ...commands,
  ])
}

class ProtocolReader {
  private buffered = Buffer.alloc(0)
  private waiting: (() => void) | undefined
  private failure: Error | undefined

  constructor(socket: Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffered = Buffer.concat([this.buffered, chunk])
      this.waiting?.()
    })
    socket.on('error', (error) => {
      this.failure = error
      this.waiting?.()
    })
  }

  async next(): Promise<{ type: string; body: Buffer }> {
    while (this.buffered.length < 5 || this.buffered.length < 1 + this.buffered.readInt32BE(1)) {
      if (this.failure) throw this.failure
      await new Promise<void>((resolve) => {
        this.waiting = resolve
      })
    }
    const length = this.buffered.readInt32BE(1)
    const type = String.fromCharCode(this.buffered[0] ?? 0)
    const body = this.buffered.subarray(5, 1 + length)
    this.buffered = this.buffered.subarray(1 + length)
    if (type === 'E') throw new Error(`Postgres refused: ${body.toString('latin1').replaceAll('\0', ' ')}`)
    return { type, body }
  }
}

function frontendMessage(type: string, payload: Buffer) {
  const header = Buffer.alloc(5)
  header.write(type, 0, 'latin1')
  header.writeInt32BE(4 + payload.length, 1)
  return Buffer.concat([header, payload])
}

function startupMessage() {
  const parameters = Buffer.from('user\0postgres\0database\0postgres\0replication\0database\0\0', 'latin1')
  const header = Buffer.alloc(8)
  header.writeInt32BE(8 + parameters.length, 0)
  header.writeInt32BE(196_608, 4)
  return Buffer.concat([header, parameters])
}

async function openReplication(port: number, slot: string, publication: string) {
  const socket = connect({ host: '127.0.0.1', port })
  const reader = new ProtocolReader(socket)
  socket.write(startupMessage())
  for (let message = await reader.next(); message.type !== 'Z'; message = await reader.next()) {
    if (message.type === 'R' && message.body.readInt32BE(0) !== 0) {
      throw new Error('Postgres asked for a password; the container should trust local connections.')
    }
  }
  const options = `proto_version '1', publication_names '${publication}', messages 'true'`
  socket.write(frontendMessage('Q', Buffer.from(`START_REPLICATION SLOT ${slot} LOGICAL 0/0 (${options})\0`)))
  const response = await reader.next()
  if (response.type !== 'W') throw new Error(`Expected the copy-both response, got '${response.type}'.`)
  return { socket, reader }
}

function isEndMarker(frame: Buffer) {
  const isLogicalMessage = frame[0] === 0x77 && frame[xLogDataHeaderBytes] === 0x4d
  return isLogicalMessage && frame.includes(Buffer.from(endMarkerPrefix))
}

async function readUntil(reader: ProtocolReader, isLast: (frame: Buffer) => boolean) {
  const frames: Buffer[] = []
  async function collect() {
    for (;;) {
      const message = await reader.next()
      if (message.type !== 'd') continue
      const frame = Buffer.from(message.body)
      frames.push(frame)
      if (isLast(frame)) return frames
    }
  }
  const timedOut = Bun.sleep(scenarioTimeoutMs).then(() => {
    throw new Error(`The stream didn't reach its last frame within ${scenarioTimeoutMs} ms.`)
  })
  return Promise.race([collect(), timedOut])
}

function fixture(container: string, extra: Record<string, unknown>) {
  return {
    recordedBy,
    server: sql(container, ['select version()']),
    recordedAtUnixMs: Date.now(),
    ...extra,
  }
}

async function save(name: string, content: unknown) {
  await writeFile(join(fixturesDirectory, `${name}.json`), `${JSON.stringify(content, null, 2)}\n`)
}

async function record(container: string, port: number, scenario: Scenario) {
  const slot = scenario.name.replaceAll('-', '_')
  sql(container, scenario.setup)
  sql(container, [`create publication ${slot} for table ${scenario.publishedTables.join(', ')}`])
  sql(container, [`select pg_create_logical_replication_slot('${slot}', 'pgoutput')`])
  for (const session of scenario.sessions) sql(container, session)
  sql(container, [`select pg_logical_emit_message(false, '${endMarkerPrefix}', '')`])

  const { socket, reader } = await openReplication(port, slot, slot)
  const frames = await readUntil(reader, isEndMarker)
  socket.destroy()

  const recorded = frames.filter((frame) => !isEndMarker(frame))
  await save(
    scenario.name,
    fixture(container, {
      sessions: scenario.sessions,
      frames: recorded.map((frame) => frame.toString('hex')),
    }),
  )
}

async function recordKeepalive(container: string, port: number) {
  sql(container, ['create table quiet (id int primary key)', 'create publication quiet for table quiet'])
  sql(container, ["select pg_create_logical_replication_slot('quiet', 'pgoutput')"])
  const { socket, reader } = await openReplication(port, 'quiet', 'quiet')
  const frames = await readUntil(reader, (frame) => frame[0] === 0x6b && frame[17] === 1)
  const asked = frames.at(-1)
  if (!asked) throw new Error('The server sent no keepalive.')

  const acknowledged = asked.readBigUInt64BE(1)
  const sentAtUnixMicros = BigInt(Date.now()) * 1000n
  const status = encodeStandbyStatus({
    writtenPosition: acknowledged,
    flushedPosition: acknowledged,
    appliedPosition: acknowledged,
    sentAtUnixMicros,
    replyRequested: false,
  })
  socket.write(frontendMessage('d', Buffer.from(status)))
  await Bun.sleep(500)
  const slotConfirmedFlush = sql(container, [
    "select confirmed_flush_lsn from pg_replication_slots where slot_name = 'quiet'",
  ])
  socket.destroy()
  if (parseWalPosition(slotConfirmedFlush) !== acknowledged) {
    throw new Error(
      `The slot is at ${slotConfirmedFlush} after a status message that flushed ${acknowledged}.`,
    )
  }

  await save(
    'keepalive',
    fixture(container, {
      frames: frames.map((frame) => frame.toString('hex')),
      acknowledgement: {
        statusMessage: Buffer.from(status).toString('hex'),
        sentAtUnixMicros: String(sentAtUnixMicros),
        slotConfirmedFlush,
      },
    }),
  )
}

if (import.meta.main) {
  await mkdir(fixturesDirectory, { recursive: true })
  const { container, port } = startServer()
  try {
    await waitUntilReady(container)
    for (const scenario of scenarios) await record(container, port, scenario)
    await recordKeepalive(container, port)
  } finally {
    run(['docker', 'stop', container])
  }
}
