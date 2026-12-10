import { UTC } from '@etlo/calendar'
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { type ConnectionTest, defineConnector, type StreamSchema } from '@etlo/connector-sdk'
import { builtInConnectors } from '@etlo/connectors'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { type Reader, UnconfirmedReaders } from '../shared/readers.ts'
import { type Engine, HeldByAgentTurn } from '../engine.ts'
import {
  cleanup,
  duckdbOf,
  hangUntilStopped,
  historyOf,
  inProcess,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { localTcpServer } from '../security/fixtures.ts'
import { allConnectors } from '../testing/connectors.ts'
import { testBastion } from '../testing/ssh-bastion.ts'
import { type SecretStore } from '../workspace/secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'

afterEach(cleanup)

const behaviour = {
  checkFails: false,
  hang: false,
  hanging: () => {},
  syncMode: 'incremental' as StreamSchema['syncMode'],
  lastRead: undefined as { state: unknown; secrets: Record<string, string> } | undefined,
}

beforeEach(() => {
  Object.assign(behaviour, {
    checkFails: false,
    hang: false,
    hanging: () => {},
    syncMode: 'incremental',
    lastRead: undefined,
  })
})

const keyed = defineConnector({
  id: 'keyed',
  name: 'Keyed',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [
    { key: 'region', label: 'Region', type: 'string' },
    { key: 'key', label: 'API key', type: 'secret' },
  ],
  async check(ctx) {
    if (behaviour.checkFails) throw new Error(`The API refused the key ${ctx.secrets.key}`)
  },
  async discover() {
    return [{ name: 'events', syncMode: behaviour.syncMode, primaryKey: ['id'], columns: { id: 'BIGINT' } }]
  },
  async *read(ctx, { state }) {
    behaviour.lastRead = { state, secrets: ctx.secrets }
    yield { type: 'records', records: [{ id: 1 }, { id: 2 }] }
    yield { type: 'checkpoint', state: { page: 1 } }
    if (behaviour.hang) {
      behaviour.hanging()
      await hangUntilStopped(ctx)
    }
  },
})

const SECRET = 'SUPERSECRETKEY123'

async function open() {
  const secrets = memorySecrets()
  const engine = await openTestEngine({ ...inProcess([...builtInConnectors, keyed]), blank: true, secrets })
  return { engine, secrets }
}

async function leftOf(engine: Engine, secrets: SecretStore, id: string) {
  const meta = metaOf(engine)
  const [file, tables, checkpoints, stages, key] = await Promise.all([
    workspaceOf(engine).source(id),
    duckdbOf(engine).tables({ schema: id }),
    duckdbOf(engine).rows(`select stream from _sync.stream_state where source_id = '${id}'`),
    duckdbOf(engine).rows<{ name: string }>(
      `select table_name as name from duckdb_tables() where schema_name = '_sync_stage' and table_name like '${id}%'`,
    ),
    secrets.get(id, 'key'),
  ])
  const runs = meta.syncRuns.latestRuns()
  const runtime = meta.sourceRuntime.all()
  const revisions = meta.tables.tables()
  return {
    file: file ?? null,
    tables: tables.map((table) => table.table),
    runs: runs.filter((run) => run.sourceId === id).map((run) => run.status),
    runtime: runtime.filter((state) => state.sourceId === id),
    revisions: revisions.filter((table) => table.name.startsWith(`${id}.`)).map((table) => table.name),
    checkpoints: checkpoints.map((row) => row.stream),
    stages: stages.map((row) => row.name),
    key,
  }
}

const nothingLeft = {
  file: null,
  tables: [],
  runs: [],
  runtime: [],
  revisions: [],
  checkpoints: [],
  stages: [],
  key: null,
}

describe('testing a source that reads logical replication', () => {
  const signInFailed: ConnectionTest = {
    status: 'failed',
    passed: [{ stage: 'port', message: 'The port answered' }],
    failed: { stage: 'sign-in', message: 'The server refused the password' },
    notes: [],
  }
  const replicatedTest = defineConnector({
    id: 'replicated_test',
    name: 'Replicated',
    version: '0.0.0',
    description: 'test',
    hosts: [],
    configFields: [{ key: 'changes', label: 'How changes are read', type: 'string' }],
    test: async () => signInFailed,
    discover: async () => [],
    async *read() {},
    sourceRead: {
      chosenBy: { key: 'changes', value: 'replication' },
      databaseBy: [],
      ready: async () => {
        throw new Error('The server refused the password again')
      },
      cleanUp: async () => [],
      async *read() {},
    },
  })

  test('a failed connection test comes back as it failed, without asking whether replication is ready', async () => {
    const engine = await openTestEngine({ ...inProcess([replicatedTest]), blank: true })

    const tested = await engine.testSource(owner, {
      connector: 'replicated_test',
      config: { changes: 'replication' },
    })

    expect(tested).toEqual(signInFailed)
  })
})

describe('creating a source', () => {
  test('a failing connection check saves nothing and its message carries no secret', async () => {
    const { engine, secrets } = await open()
    behaviour.checkFails = true
    const entries = await engine.historyEntries(owner)

    const created = engine.createSource(owner, { name: 'Keyed', connector: 'keyed', config: { key: SECRET } })
    const error = (await created.catch((caught: unknown) => caught)) as Error
    expect(error).toBeInstanceOf(Error)
    expect(error.message).toContain('The API refused the key')
    expect(error.message).not.toContain(SECRET)
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)
    expect(await engine.historyEntries(owner)).toEqual(entries)
  })

  test('a given id that is taken is refused; a name whose id is taken gets a numbered one', async () => {
    const { engine } = await open()
    await engine.createSource(owner, { id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })

    const again = engine.createSource(owner, { id: 'keyed', name: 'Other', connector: 'keyed', config: {} })
    await expect(again).rejects.toThrow('A source with id "keyed" already exists')
    const named = await engine.createSource(owner, { name: 'Keyed', connector: 'keyed', config: {} })
    expect(named.result.id).toBe('keyed_2')
    expect(await workspaceOf(engine).source('keyed')).toMatchObject({ name: 'Keyed' })
  })

  test("carries over the connector's test settings and starts the first sync", async () => {
    const { engine, secrets } = await open()
    const settings = { config: { region: 'eu' }, secrets: { key: SECRET } }
    await engine.saveConnectorTestSettings(owner, 'keyed', settings)

    const { result: source } = await engine.createSource(owner, {
      name: 'Keyed',
      connector: 'keyed',
      config: {},
    })
    expect(source.config).toEqual({ region: 'eu' })
    expect(await secrets.get('keyed', 'key')).toBe(SECRET)
    expect(engine.isSyncing(owner, 'keyed')).toBe(true)
    const first = await engine.sync(owner, 'keyed')
    expect(first).toMatchObject({ status: 'succeeded', records: 2, changedTables: ['keyed.events'] })
    expect(behaviour.lastRead?.secrets).toEqual({ key: SECRET })
  })
})

async function syncedSource(engine: Engine, options: { inTurn?: boolean } = {}) {
  const input = { name: 'Keyed', connector: 'keyed', config: { key: SECRET }, scheduleMinutes: 60 }
  const changes = options.inTurn ? { changes: engine.turnChanges } : {}
  await engine.createSource(owner, input, changes)
  expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')
  metaOf(engine).sourceRuntime.save({ sourceId: 'keyed', consecutiveStalls: 3, schedulePaused: true })
}

describe('editing a source', () => {
  test('checks the connection again when a setting that says how to connect changed, and saves nothing it refused', async () => {
    const { engine } = await open()
    await engine.createSource(owner, {
      name: 'Keyed',
      connector: 'keyed',
      config: { region: 'eu', key: SECRET },
    })
    behaviour.checkFails = true

    const moved = engine.editSource(owner, 'keyed', { config: { region: 'us' } })

    await expect(moved).rejects.toThrow('The API refused the key ***')
    expect((await workspaceOf(engine).source('keyed'))?.config).toEqual({ region: 'eu' })
  })
})

describe('deleting a source', () => {
  test('leaves nothing behind, and a new source with the same id starts clean', async () => {
    const { engine, secrets } = await open()
    await syncedSource(engine)
    expect(await leftOf(engine, secrets, 'keyed')).toMatchObject({
      tables: ['events'],
      runs: ['succeeded'],
      runtime: [{ consecutiveStalls: 3, schedulePaused: true }],
      revisions: ['keyed.events'],
      checkpoints: ['events'],
      key: SECRET,
    })

    await engine.deleteSource(owner, 'keyed')
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)

    await engine.createSource(owner, { name: 'Keyed', connector: 'keyed', config: {}, scheduleMinutes: 60 })
    expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')
    expect(behaviour.lastRead).toEqual({ state: undefined, secrets: {} })
    const [status] = (await engine.sourceStatuses(owner)).filter((source) => source.id === 'keyed')
    expect(status).toMatchObject({ schedulePaused: false })
    expect(status?.tables).toMatchObject([{ name: 'keyed.events', revision: 1, rows: 2 }])
  })

  test('refused because the open agent turn holds its file, leaves everything in place', async () => {
    const { engine, secrets } = await open()
    await engine.beginAgentTurn(owner, 'turn-1')
    await syncedSource(engine, { inTurn: true })
    const before = await leftOf(engine, secrets, 'keyed')

    const deleted = engine.deleteSource(owner, 'keyed')
    await expect(deleted).rejects.toBeInstanceOf(HeldByAgentTurn)
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(before)
    await engine.endAgentTurn(owner, 'turn-1', 'Add a source')
  })

  test.each(['incremental', 'snapshot'] as const)(
    'mid-sync, stops the %s read first and ends with nothing left',
    async (syncMode) => {
      const { engine, secrets } = await open()
      Object.assign(behaviour, { hang: true, syncMode })
      const hanging = new Promise<void>((resolve) => (behaviour.hanging = resolve))
      await engine.createSource(owner, { name: 'Keyed', connector: 'keyed', config: { key: SECRET } })
      const run = engine.sync(owner, 'keyed')
      await hanging

      await engine.deleteSource(owner, 'keyed')
      expect((await run).status).toBe('stopped')
      expect(engine.isSyncing(owner, 'keyed')).toBe(false)
      expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)
    },
  )

  test('of an unknown source is refused', async () => {
    const { engine } = await open()
    await expect(engine.deleteSource(owner, 'nope')).rejects.toThrow('Unknown source "nope"')
  })
})

async function readSource(engine: Engine) {
  await syncedSource(engine)
  await engine.saveModel(owner, 'events', 'select * from keyed.events')
  await engine.saveModel(owner, 'event_count', 'select count(*) as n from models.events')
  await engine.saveDashboard(owner, {
    id: 'board',
    title: 'Board',
    blocks: [{ id: 'all', title: 'All', type: 'table', sql: 'select * from keyed.events' }],
  })
}

describe('the reader rule', () => {
  const events: Reader = { kind: 'model', id: 'events' }
  const dashboard: Reader = { kind: 'dashboard', id: 'board' }

  test("a source's readers are the models and dashboards reading its tables, for any role", async () => {
    const { engine } = await open()
    await syncedSource(engine)
    expect(await engine.sourceReaders(viewer, 'keyed')).toEqual([])

    await readSource(engine)
    expect(await engine.sourceReaders(viewer, 'keyed')).toEqual([events, dashboard])
    await expect(engine.sourceReaders(viewer, 'nope')).rejects.toThrow('Unknown source "nope"')
  })

  test('without a confirmation, a delete is refused while the source has readers, naming them', async () => {
    const { engine, secrets } = await open()
    await readSource(engine)
    const before = await leftOf(engine, secrets, 'keyed')

    const deleted = engine.deleteSource(owner, 'keyed')
    const error = (await deleted.catch((caught: unknown) => caught)) as Error
    expect(error).toBeInstanceOf(UnconfirmedReaders)
    expect((error as UnconfirmedReaders).readers).toEqual([events, dashboard])
    expect(error.message).toBe(
      "Change or delete what reads keyed's tables first: model events, dashboard board.",
    )
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(before)
  })

  test('a confirmation that differs from the readers now, as a set, is refused naming the current ones', async () => {
    const { engine, secrets } = await open()
    await readSource(engine)
    const before = await leftOf(engine, secrets, 'keyed')
    const differing: Record<string, Reader[]> = {
      added: [events, dashboard, { kind: 'dashboard', id: 'gone' }],
      removed: [events],
      swapped: [events, { kind: 'dashboard', id: 'other' }],
      kindsSwapped: [
        { kind: 'dashboard', id: 'events' },
        { kind: 'model', id: 'board' },
      ],
      empty: [],
    }

    for (const readers of Object.values(differing)) {
      const deleted = engine.deleteSource(owner, 'keyed', { readers })
      const error = (await deleted.catch((caught: unknown) => caught)) as Error
      expect(error).toBeInstanceOf(UnconfirmedReaders)
      expect((error as UnconfirmedReaders).readers).toEqual([events, dashboard])
      expect(error.message).toBe(
        "What reads keyed's tables changed since you looked; they are now read by model events, " +
          'dashboard board. Check these, then delete again or change them first.',
      )
    }
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(before)
  })

  test('confirming the exact readers, in any order, deletes the source', async () => {
    const { engine, secrets } = await open()
    await readSource(engine)

    await engine.deleteSource(owner, 'keyed', { readers: [dashboard, events] })
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)
  })

  test('with no readers, a delete goes ahead with no confirmation or an empty one', async () => {
    const { engine, secrets } = await open()
    await syncedSource(engine)
    await engine.deleteSource(owner, 'keyed')
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)

    await syncedSource(engine)
    await engine.deleteSource(owner, 'keyed', { readers: [] })
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)
  })

  test('confirmed readers that have since gone are refused, saying nothing reads the source now', async () => {
    const { engine } = await open()
    await syncedSource(engine)

    const deleted = engine.deleteSource(owner, 'keyed', { readers: [events] })
    await expect(deleted).rejects.toThrow(
      "What reads keyed's tables changed since you looked: there are no readers now. Delete again",
    )
  })

  test("the agent's delete tool never confirms, so it is refused while readers exist and names them", async () => {
    const { engine, secrets } = await open()
    await readSource(engine)
    const before = await leftOf(engine, secrets, 'keyed')
    const agent = buildAgent(engine, new MockLanguageModelV4(), { principal: owner, timezone: UTC })
    const options = {
      toolCallId: 'call',
      messages: [],
      abortSignal: new AbortController().signal,
      context: {},
    }

    await engine.beginAgentTurn(owner, 'turn-1')
    const deleted = agent.tools.delete_source.execute!({ sourceId: 'keyed' }, options)
    await expect(deleted).rejects.toThrow(
      "Change or delete what reads keyed's tables first: model events, dashboard board.",
    )
    await engine.endAgentTurn(owner, 'turn-1', 'Delete keyed')
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(before)
  })

  test("an agent's delete refused for readers leaves the source's file free for a direct change", async () => {
    const { engine, secrets } = await open()
    await readSource(engine)
    await engine.beginAgentTurn(owner, 'turn-1')
    const refused = engine.deleteSource(owner, 'keyed', { changes: engine.turnChanges })
    await expect(refused).rejects.toBeInstanceOf(UnconfirmedReaders)

    await engine.deleteSource(owner, 'keyed', { readers: [events, dashboard] })
    expect(await leftOf(engine, secrets, 'keyed')).toEqual(nothingLeft)
    await engine.endAgentTurn(owner, 'turn-1', 'Delete keyed')
  })

  test("an agent's delete refused for readers keeps a hand edit of the source's file out of the turn's entry", async () => {
    const { engine } = await open()
    await readSource(engine)
    await engine.beginAgentTurn(owner, 'turn-1')
    await engine.saveModel(owner, 'other', 'select 1 as x', { changes: engine.turnChanges })
    const refused = engine.deleteSource(owner, 'keyed', { changes: engine.turnChanges })
    await expect(refused).rejects.toBeInstanceOf(UnconfirmedReaders)
    await renameByHand(engine, 'keyed', 'Renamed by hand')
    await engine.endAgentTurn(owner, 'turn-1', 'Delete keyed')

    const [entry] = await historyOf(engine).log(1)
    expect(entry).toMatchObject({ turnId: 'turn-1' })
    expect(await historyOf(engine).changedPaths(entry!.id)).toEqual(['models/other.sql'])
  })

  test('a direct delete refused for readers moves no head, not even for a hand edit of its file', async () => {
    const { engine } = await open()
    await readSource(engine)
    await renameByHand(engine, 'keyed', 'Renamed by hand')
    const head = await historyOf(engine).head()

    await expect(engine.deleteSource(owner, 'keyed')).rejects.toBeInstanceOf(UnconfirmedReaders)
    expect(await historyOf(engine).head()).toBe(head)
  })
})

async function renameByHand(engine: Engine, id: string, name: string) {
  const source = await workspaceOf(engine).source(id)
  expect(source).toBeDefined()
  const path = join(workspaceOf(engine).root, workspaceOf(engine).projectFile('sources', id))
  await writeFile(path, `${JSON.stringify({ ...source!, name }, null, 2)}\n`)
}

describe('a source reached through an SSH bastion', () => {
  const PASSWORD = 'db-pass-7731'
  const BASTION_PASSWORD = 'bastion-pass-4419'

  async function tunnelled() {
    const engine = await openTestEngine({ connectors: allConnectors, networkAccess: 'private', blank: true })
    const db = localTcpServer('ok')
    const bastion = await testBastion({ password: BASTION_PASSWORD })
    onCleanup(() => bastion.close())
    const bastionName = `127.0.0.1:${bastion.port}`
    const config = {
      host: '127.0.0.1',
      port: db.port,
      password: PASSWORD,
      connect: 'ssh-tunnel',
      sshHost: '127.0.0.1',
      sshPort: bastion.port,
      sshUser: 'etlo',
      sshSignIn: 'password',
      sshPassword: BASTION_PASSWORD,
    }
    const confirmedHosts = [`127.0.0.1:${db.port}`, bastionName]
    const input = { connector: 'test_tunnelling', config, confirmedHosts }
    return { engine, db, bastion, bastionName, input }
  }

  test("stops the first connection test with the bastion's fingerprint, and once accepted keeps it outside the project", async () => {
    const { engine, db, bastion, bastionName, input } = await tunnelled()

    const first = await engine.testSource(owner, input)
    expect(first.status).toBe('key-to-accept')
    if (first.status !== 'key-to-accept') return
    expect(first.hostKey).toEqual({ host: bastionName, fingerprint: bastion.fingerprint, accepted: null })
    expect(first.passed.map(({ stage }) => stage)).toEqual(['bastion'])
    expect(first.failed.message).toContain(bastion.fingerprint)
    await expect(engine.createSource(owner, { ...input, name: 'Shop' })).rejects.toThrow(
      "showed a key Etlo hasn't seen before",
    )
    expect(db.heard).toEqual([])

    const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
    const accepted = await engine.testSource(owner, { ...input, acceptedHostKeys })
    expect(accepted.status).toBe('passed')
    expect(accepted.passed.map(({ stage }) => stage)).toEqual([
      'bastion',
      'host-key',
      'bastion-sign-in',
      'forward',
      'port',
      'sign-in',
    ])

    await engine.createSource(owner, { ...input, name: 'Shop', acceptedHostKeys })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
    expect(db.heard).toContain(`password ${PASSWORD}`)
    const file = JSON.stringify(await workspaceOf(engine).source('shop'))
    expect(file).not.toContain(bastion.fingerprint)
    expect(file).not.toContain(BASTION_PASSWORD)
  })

  test('stops every sync once the key changed, until the user accepts the new one in the settings', async () => {
    const { engine, bastion, bastionName, input } = await tunnelled()
    const before = bastion.fingerprint
    await engine.createSource(owner, { ...input, name: 'Shop', acceptedHostKeys: { [bastionName]: before } })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')

    await bastion.replaceHostKey()
    const stopped = await engine.sync(owner, 'shop')
    expect(stopped.status).toBe('failed')
    expect(stopped.error).toContain(
      `The key of ${bastionName} changed: it was ${before} and is now ${bastion.fingerprint}`,
    )

    const tested = await engine.testSource(owner, {
      connector: 'test_tunnelling',
      source: 'shop',
      config: {},
    })
    expect(tested.status === 'key-to-accept' && tested.hostKey).toEqual({
      host: bastionName,
      fingerprint: bastion.fingerprint,
      accepted: before,
    })
    await engine.editSource(owner, 'shop', {
      config: {},
      acceptedHostKeys: { [bastionName]: bastion.fingerprint },
    })
    expect((await engine.sync(owner, 'shop')).status).toBe('succeeded')
  })

  test('forgets the accepted key with the source, so a new source of the same id asks again', async () => {
    const { engine, bastion, bastionName, input } = await tunnelled()
    const acceptedHostKeys = { [bastionName]: bastion.fingerprint }
    await engine.createSource(owner, { ...input, name: 'Shop', acceptedHostKeys })
    await engine.sync(owner, 'shop')
    await engine.deleteSource(owner, 'shop')
    await expect(engine.createSource(owner, { ...input, name: 'Shop' })).rejects.toThrow(
      "showed a key Etlo hasn't seen before",
    )
  })
})
