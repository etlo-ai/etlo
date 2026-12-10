import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  BASTION_HOST,
  defineConnector,
  dialedInStages,
  dialFailureOf,
  errorMessage,
  rawJson,
  stagedTest,
  TLS_FIELDS,
  TUNNEL_FIELDS,
  type ConnectorContext,
  type DatabaseTable,
  type StreamSchema,
} from '@etlo/connector-sdk'
import { builtInConnectors, demoConnector } from '@etlo/connectors'
import { getCACertificates } from 'node:tls'
import { columnarTestConnector } from './columnar-test-connector.ts'

const items: StreamSchema = {
  name: 'items',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: { id: 'BIGINT' },
}

const chatty = defineConnector({
  id: 'test_chatty',
  name: 'Chatty',
  version: '1.0.0',
  description: 'test',
  hosts: ['127.0.0.1'],
  configFields: [
    { key: 'url', label: 'URL', type: 'string' },
    { key: 'fail', label: 'Fail', type: 'string' },
    { key: 'token', label: 'Token', type: 'secret' },
  ],
  async check(ctx) {
    if (ctx.config.fail) throw new Error(`the API refused the token ${ctx.secrets.token}`)
  },
  async discover(ctx) {
    ctx.log('discovering')
    return [items]
  },
  async *read(ctx, { stream, state }) {
    ctx.debug(`reading ${stream.name} from ${JSON.stringify(state)}`)
    ctx.waitingUntil?.(1_000)
    ctx.credentialObtained?.('access-token-1')
    ctx.trace?.({ type: 'wait', reason: 'a declared wait', ms: 0 })
    const response = await ctx.fetch(`${String(ctx.config.url)}/items`, { signal: ctx.signal })
    const body = (await response.json()) as { items: Record<string, unknown>[] }
    ctx.inspect?.(stream.name, body.items, ['id'])
    ctx.partitions?.report(stream.name, { from: 'config.url', read: [{ page: 1 }], total: 1 })
    yield { type: 'records', records: body.items }
    yield { type: 'checkpoint', state: { after: body.items.length } }
  },
})

const endless = defineConnector({
  id: 'test_endless',
  name: 'Endless',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [items],
  async *read(ctx) {
    for (let page = 1; ; page++) {
      ctx.log(`page ${page}`)
      yield { type: 'records', records: [{ id: page }] }
    }
  },
})

const rotating = defineConnector({
  id: 'test_rotating',
  name: 'Rotating',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [
    { key: 'replace', label: 'Key to replace', type: 'string' },
    { key: 'token', label: 'Token', type: 'secret' },
  ],
  discover: async () => [items],
  async *read(ctx) {
    const key = typeof ctx.config.replace === 'string' ? ctx.config.replace : 'token'
    await ctx.secretReplaced?.(key, 'tok-rotated-2')
    ctx.log(
      ctx.secrets.token === 'tok-rotated-2' ? 'reading with the rotated token' : 'reading with the old token',
    )
    yield { type: 'records', records: [{ id: 1 }] }
  },
})

const leaky = defineConnector({
  id: 'test_leaky',
  name: 'Leaky',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [{ key: 'token', label: 'Token', type: 'secret' }],
  discover: async () => [items],
  async *read(ctx) {
    ctx.credentialObtained?.('access-token-9')
    ctx.log(`signed in with ${ctx.secrets.token}, got access-token-9`)
    throw new Error(`the API refused ${ctx.secrets.token}, then access-token-9`)
  },
})

export const CHANNEL_CLOSED_EXIT_CODE = 3
export const CHANNEL_CLOSED_MARKER = 'the-connector-closed-its-channel'
export const SECRET_SAVED_MARKER = 'the-engine-saved-the-secret'

const disconnecting = defineConnector({
  id: 'test_disconnecting',
  name: 'Disconnecting',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [
    { key: 'markers', label: 'Folder of markers', type: 'string' },
    { key: 'token', label: 'Token', type: 'secret' },
  ],
  discover: async () => [items],
  async *read(ctx) {
    const markers = String(ctx.config.markers)
    void ctx.secretReplaced?.('token', 'tok-rotated-2')
    process.removeAllListeners('disconnect')
    process.disconnect?.()
    writeFileSync(join(markers, CHANNEL_CLOSED_MARKER), '')
    while (!existsSync(join(markers, SECRET_SAVED_MARKER))) await Bun.sleep(10)
    process.exit(CHANNEL_CLOSED_EXIT_CODE)
  },
})

const more: StreamSchema = { ...items, name: 'more' }
const after: StreamSchema = { ...items, name: 'after' }

const crashing = defineConnector({
  id: 'test_crashing',
  name: 'Crashing',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [items, more, after],
  async *read(_ctx, { stream }) {
    if (stream.name === 'more') process.kill(process.pid, 'SIGKILL')
    yield { type: 'records', records: [{ id: 1 }, { id: 2 }] }
  },
})

const thrown: StreamSchema = { ...items, name: 'thrown' }
const rejected: StreamSchema = { ...items, name: 'rejected' }
const named: StreamSchema = { ...items, name: 'named' }

const UNTIL_THE_CRASH_ENDS_THE_PROCESS_MS = 10_000

const throwing = defineConnector({
  id: 'test_throwing',
  name: 'Throwing',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [{ key: 'token', label: 'Token', type: 'secret' }],
  discover: async () => [thrown, rejected, named],
  async *read(ctx, { stream }) {
    if (stream.name === 'thrown') {
      setTimeout(() => {
        throw new TypeError(`a callback nobody awaits threw holding ${ctx.secrets.token}`)
      })
    } else if (stream.name === 'named') {
      const error = new Error('a promise nobody awaits rejected')
      error.name = `NamedFor${ctx.secrets.token}`
      void Promise.reject(error)
    } else {
      void Promise.reject(new Error(`a promise nobody awaits rejected holding ${ctx.secrets.token}`))
    }
    await Bun.sleep(UNTIL_THE_CRASH_ENDS_THE_PROCESS_MS)
  },
})

export const SPINNING_PAGE_TAKEN_LOG = 'its page was taken, so it loops for ever'

const UNTIL_THE_PAGE_AND_LOG_REACH_THE_ENGINE_MS = 50

const spinning = defineConnector({
  id: 'test_spinning',
  name: 'Spinning',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [items],
  async *read(ctx) {
    yield { type: 'records', records: [{ id: 1 }] }
    ctx.log(SPINNING_PAGE_TAKEN_LOG)
    await Bun.sleep(UNTIL_THE_PAGE_AND_LOG_REACH_THE_ENGINE_MS)
    while (true) {}
  },
})

const patient = defineConnector({
  id: 'test_patient',
  name: 'Patient',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [items],
  async *read(ctx) {
    yield { type: 'records', records: [{ id: 1 }] }
    const stopped = Promise.withResolvers<void>()
    ctx.signal.addEventListener('abort', () => stopped.resolve(), { once: true })
    await stopped.promise
    ctx.log(`stopped: ${errorMessage(ctx.signal.reason)}`)
  },
})

const RANDOM_FILL_MAX = 65_536

// macOS: the VM compressor shrinks repeated bytes under memory pressure, so random bytes are needed to grow past the memory limit.
function incompressibleMegabyte() {
  const bytes = new Uint8Array(1024 * 1024)
  for (let offset = 0; offset < bytes.length; offset += RANDOM_FILL_MAX) {
    crypto.getRandomValues(bytes.subarray(offset, offset + RANDOM_FILL_MAX))
  }
  return bytes
}

const ALLOCATION_PACE_MS = 1

const hungry = defineConnector({
  id: 'test_hungry',
  name: 'Hungry',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [items],
  async *read() {
    const hoard: Uint8Array[] = []
    while (true) {
      hoard.push(incompressibleMegabyte())
      Bun.sleepSync(ALLOCATION_PACE_MS)
    }
  },
})

const replies: StreamSchema = {
  name: 'replies',
  primaryKey: ['id'],
  syncMode: 'snapshot',
  columns: { id: 'BIGINT', reply: 'VARCHAR' },
}

async function exchanged(ctx: ConnectorContext) {
  const port = Number(ctx.config.dialPort ?? ctx.config.port)
  const stream = await ctx.dial({ host: String(ctx.config.host), port })
  const reply = new Promise<string>((resolve, reject) => {
    stream.once('data', (data: Buffer) => resolve(data.toString()))
    stream.once('error', reject)
  })
  stream.write(`password ${ctx.secrets.password ?? ''}`)
  try {
    return await reply
  } finally {
    stream.destroy()
  }
}

const dialing = defineConnector({
  id: 'test_dialing',
  name: 'Dialing',
  version: '1.0.0',
  description: 'test',
  hosts: ['{{ config.host }}:{{ config.port }}'],
  configFields: [
    { key: 'host', label: 'Host', type: 'string', required: true },
    { key: 'port', label: 'Port', type: 'number', required: true },
    { key: 'dialPort', label: 'Port it dials', type: 'number' },
    { key: 'password', label: 'Password', type: 'secret' },
  ],
  async check(ctx) {
    await exchanged(ctx)
  },
  test: (ctx) =>
    stagedTest(async (stages) => {
      const reply = await exchanged(ctx).catch((error: unknown) => {
        const failure = dialFailureOf(error)
        return stages.fail(failure?.stage ?? 'port', failure?.message ?? errorMessage(error))
      })
      const host = String(ctx.config.host)
      stages.pass('port', `${host} answered`)
      stages.pass(
        'sign-in',
        `Signed in to postgres://etlo:${ctx.secrets.password ?? ''}@${host}, which said ${reply}`,
      )
    }),
  discover: async () => [replies],
  async *read(ctx) {
    yield { type: 'records', records: [{ id: 1, reply: await exchanged(ctx) }] }
  },
})

const tunnelling = defineConnector({
  id: 'test_tunnelling',
  name: 'Tunnelling',
  version: '1.0.0',
  description: 'test',
  hosts: ['{{ config.host }}:{{ config.port }}', BASTION_HOST],
  configFields: [
    { key: 'host', label: 'Host', type: 'string', required: true },
    { key: 'port', label: 'Port', type: 'number', required: true },
    { key: 'dialPort', label: 'Port it dials', type: 'number' },
    { key: 'password', label: 'Password', type: 'secret' },
    ...TUNNEL_FIELDS,
    ...TLS_FIELDS,
  ],
  async check(ctx) {
    await exchanged(ctx)
  },
  test: (ctx) =>
    stagedTest(async (stages) => {
      const address = { host: String(ctx.config.host), port: Number(ctx.config.port) }
      const stream = await dialedInStages(stages, ctx, address)
      stream.destroy()
      const reply = await exchanged(ctx)
      stages.pass('sign-in', `Signed in, and the database said ${reply}`)
    }),
  discover: async () => [replies],
  async *read(ctx) {
    yield { type: 'records', records: [{ id: 1, reply: await exchanged(ctx) }] }
  },
})

export const UNTRUSTED_SYSTEM_AUTHORITIES = 'system authorities untrusted'

const trusting = defineConnector({
  id: 'test_trusting',
  name: 'Trusting',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  test: () =>
    stagedTest(async (stages) => {
      const trusted = new Set(getCACertificates('default'))
      const untrusted = getCACertificates('system').filter((authority) => !trusted.has(authority))
      stages.pass('tls', `${untrusted.length} ${UNTRUSTED_SYSTEM_AUTHORITIES}`)
    }),
  discover: async () => [],
  async *read() {},
})

export const PICKABLE_TABLES: DatabaseTable[] = [
  {
    schema: 'public',
    name: 'orders',
    kind: 'table',
    estimatedRows: 1200,
    sizeBytes: 98_304,
    readable: true,
    hasPrimaryKey: true,
    replicaIdentity: 'carries the primary key',
    cursorCandidates: ['updated_at'],
  },
  {
    schema: 'public',
    name: 'customers',
    kind: 'table',
    estimatedRows: 40,
    sizeBytes: 16_384,
    readable: true,
    hasPrimaryKey: true,
    replicaIdentity: 'carries the primary key',
    cursorCandidates: [],
  },
  {
    schema: 'payroll',
    name: 'salaries',
    kind: 'table',
    estimatedRows: 'unknown',
    sizeBytes: 8192,
    readable: false,
    hasPrimaryKey: false,
    replicaIdentity: 'lacks the primary key',
    cursorCandidates: [],
  },
]

const pickedTables = (ctx: ConnectorContext) =>
  Array.isArray(ctx.config.tables) ? ctx.config.tables.map(String) : []

const picking = defineConnector({
  id: 'test_picking',
  name: 'Picking',
  version: '1.0.0',
  description: 'test',
  hosts: ['{{ config.host }}:{{ config.port }}'],
  configFields: [
    { key: 'host', label: 'Host', type: 'string', required: true },
    { key: 'port', label: 'Port', type: 'number', required: true },
    { key: 'password', label: 'Password', type: 'secret' },
    { key: 'tables', label: 'Tables', type: 'tables', required: true },
    { key: 'cursors', label: 'Cursor columns', type: 'cursors' },
  ],
  async tables(ctx) {
    const reply = await exchanged(ctx)
    if (reply !== 'ok') throw new Error(`the server refused password ${ctx.secrets.password}: ${reply}`)
    return PICKABLE_TABLES
  },
  async check(ctx) {
    await exchanged(ctx)
  },
  discover: async (ctx) => pickedTables(ctx).map((table) => ({ ...items, name: table.replace('.', '_') })),
  async *read() {
    yield { type: 'records', records: [{ id: 1 }] }
  },
})

const committing = defineConnector({
  id: 'test_committing',
  name: 'Committing',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [{ key: 'changes', label: 'How changes are read', type: 'string' }],
  discover: async () => [items, { ...items, name: 'others' }],
  async *read() {},
  sourceRead: {
    chosenBy: { key: 'changes', value: 'replication' },
    databaseBy: [],
    ready: async () => ({ lacks: [], statements: [] }),
    cleanUp: async () => [],
    async *read(ctx, { streams, state, committed }) {
      const heard = committed[Symbol.asyncIterator]()
      for (const at of [1, 2]) {
        for (const { name } of streams) yield { type: 'records', stream: name, records: [{ id: at }] }
        yield { type: 'checkpoint', state: { at } }
        const next = await heard.next()
        ctx.log(`committed ${JSON.stringify(next.value)}, read from ${JSON.stringify(state)}`)
      }
    },
  },
})

const demo = demoConnector({ historyMs: 180 * 24 * 60 * 60 * 1000, pageLatencyMs: 0 })

const richValuesRecord = () => ({
  id: 1,
  big: 9007199254740993n,
  negBig: -9223372036854775808n,
  when: new Date('2026-03-01T10:20:30.456Z'),
  bytes: new Uint8Array([0, 1, 127, 255]),
  buffer: new Uint8Array([10, 20, 30]).buffer,
  raw: rawJson('{"big":9007199254740993,"dec":0.1000000000000000055511151231257827}'),
  nested: { present: 'ok', missing: undefined, list: [1, undefined, 'two'] },
  notANumber: Number.NaN,
  infinite: Number.POSITIVE_INFINITY,
  plain: { text: 'héllo\n"world"', flag: true, empty: null, count: 42.5 },
})

const valuesStream: StreamSchema = {
  name: 'values',
  primaryKey: ['id'],
  syncMode: 'snapshot',
  columns: {
    id: 'BIGINT',
    big: 'BIGINT',
    negBig: 'BIGINT',
    when: 'TIMESTAMP',
    bytes: 'BLOB',
    buffer: 'BLOB',
    raw: 'JSON',
    nested: 'JSON',
    notANumber: 'DOUBLE',
    infinite: 'DOUBLE',
    plain: 'JSON',
  },
}

const richValues = defineConnector({
  id: 'test_values',
  name: 'Rich values',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  discover: async () => [valuesStream],
  async *read() {
    yield { type: 'records', records: [richValuesRecord()] }
  },
  sourceRead: {
    chosenBy: { key: 'changes', value: 'replication' },
    databaseBy: [],
    ready: async () => ({ lacks: [], statements: [] }),
    cleanUp: async () => [],
    async *read() {
      yield { type: 'records', stream: 'values', records: [richValuesRecord()] }
    },
  },
})

export const connectors = [
  demo,
  chatty,
  endless,
  rotating,
  disconnecting,
  leaky,
  crashing,
  throwing,
  spinning,
  patient,
  hungry,
  dialing,
  tunnelling,
  picking,
  committing,
  trusting,
  richValues,
  columnarTestConnector,
]

export const allConnectors = [...connectors, ...builtInConnectors.filter((builtin) => builtin.id !== demo.id)]
