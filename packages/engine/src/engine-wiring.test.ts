import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConnector, type Connector } from '@etlo/connector-sdk'
import { builtInConnectors } from '@etlo/connectors'
import type { HostSessionOptions } from './browser/protocol.ts'
import type { ConnectorLauncher } from './connector-process/launcher.ts'
import { ConnectorPids } from './connector-process/connector-pids.ts'
import type { Engine } from './engine.ts'
import { connectBrowserHost, fixtureSite, TestBrowserHost } from './testing/browser-host.ts'
import {
  cleanup,
  demoEngine,
  duckdbOf,
  InProcessLauncher,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  TEST_WAREHOUSE_KEY,
  workspaceOf,
} from './testing/harness.ts'
import { memorySecrets } from './testing/memory-secrets.ts'
import { StaleHead } from './workspace/history.ts'
import { Workspace } from './workspace/workspace.ts'

afterEach(cleanup)

class OrderedHost extends TestBrowserHost {
  readonly calls: string[] = []
  private readonly partitions = new Map<string, string>()

  override async open(session: string, options: HostSessionOptions) {
    this.partitions.set(session, options.partition)
    await super.open(session, options)
  }

  override async close(session: string) {
    this.calls.push(`close ${this.partitions.get(session)}`)
    await super.close(session)
  }

  override async handOver(from: string, to: string) {
    this.calls.push(`hand over ${from} to ${to}`)
    await super.handOver(from, to)
  }

  override async forget(partition: string) {
    this.calls.push(`forget ${partition}`)
    await super.forget(partition)
  }
}

async function siteOpenInChat() {
  const site = fixtureSite()
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  await engine.saveConnector(owner, {
    id: 'listed',
    name: 'Listed',
    transport: 'browser',
    browser: { startPage: `${site.origin}/`, delayMs: 250 },
    hosts: ['127.0.0.1'],
    baseUrl: site.origin,
    streams: [
      {
        name: 'invoice',
        path: '/api/invoices',
        records: 'invoices',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
      },
    ],
  })
  const server = serveTestEngine(engine, 'launch-token')
  const host = new OrderedHost()
  await connectBrowserHost(`http://127.0.0.1:${server.port}`, 'launch-token', host)
  await engine.openSite(owner, 'chat', 'listed', `${site.origin}/`)
  return { engine, host }
}

const ofTestSession = (calls: string[]) => calls.filter((call) => call.includes('test:listed'))

describe('the site inspection beside the chat goes before the session it shows', () => {
  test('adding a source of the open connector closes the view, then hands its session to the source', async () => {
    const { engine, host } = await siteOpenInChat()

    await engine.createSource(owner, { name: 'Listed', connector: 'listed', config: {} })
    expect(ofTestSession(host.calls)).toEqual(['close test:listed', 'hand over test:listed to listed'])
  })

  test('deleting the open connector closes the view, then forgets its session', async () => {
    const { engine, host } = await siteOpenInChat()

    await engine.deleteConnector(owner, 'listed')
    expect(ofTestSession(host.calls)).toEqual(['close test:listed', 'forget test:listed'])
  })
})

class CountingLauncher implements ConnectorLauncher {
  opened = 0
  closed = 0
  private readonly inner: InProcessLauncher

  constructor(connectors: Connector[]) {
    this.inner = new InProcessLauncher(connectors)
  }

  async open(...args: Parameters<ConnectorLauncher['open']>) {
    const session = await this.inner.open(...args)
    this.opened++
    return {
      ...session,
      close: async (reason?: string) => {
        this.closed++
        await session.close(reason)
      },
    }
  }

  async close() {
    await this.inner.close()
  }
}

const shaped = defineConnector({
  id: 'shaped',
  name: 'Shaped',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [],
  async discover() {
    return [{ name: 'items', syncMode: 'snapshot', primaryKey: ['id'], columns: { id: 'BIGINT' } }]
  },
  async *read() {
    yield { type: 'records', records: [{ id: 1 }] }
  },
})

test("a sync whose reads fail after its connector's session opened closes that session", async () => {
  const launcher = new CountingLauncher([shaped])
  const engine = await openTestEngine({ connectors: [shaped], launcher, inMemory: false })
  await workspaceOf(engine).saveSource({ id: 'shaped', name: 'Shaped', connector: 'shaped', config: {} })
  const meta = new Database(workspaceOf(engine).metadataPath)
  meta
    .query('insert into response_shapes (connector, stream, shape, tested_at) values (?, ?, ?, ?)')
    .run('shaped', 'items', '{ not json', new Date().toISOString())
  meta.close()

  const outcome = await engine.sync(owner, 'shaped')
  expect(outcome.status).toBe('failed')
  expect(launcher.opened).toBe(1)
  expect(launcher.closed).toBe(1)
})

const engineFolder = fileURLToPath(new URL('..', import.meta.url))

const HOLD_WAREHOUSE = `
import { DuckDBInstance } from '@duckdb/node-api'
const instance = await DuckDBInstance.create(':memory:')
const connection = await instance.connect()
await connection.run('load httpfs')
await connection.run(\`attach '\${process.env.WAREHOUSE}' as warehouse (encryption_key '\${process.env.KEY}')\`)
console.log('held')
setInterval(() => {}, 60_000)
`

async function warehouseHeldByAnotherProcess(workspace: Workspace) {
  const holder = Bun.spawn([process.execPath, '-e', HOLD_WAREHOUSE], {
    cwd: engineFolder,
    env: { ...process.env, WAREHOUSE: workspace.databasePath, KEY: TEST_WAREHOUSE_KEY },
    stdout: 'pipe',
  })
  onCleanup(() => holder.kill('SIGKILL'))
  const reader = holder.stdout.getReader()
  const { value } = await reader.read()
  reader.releaseLock()
  expect(new TextDecoder().decode(value)).toContain('held')
}

test("an engine refused the warehouse's lock leaves the connector processes of the one holding it running", async () => {
  const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  const workspace = new Workspace(root)
  await workspace.init(UTC)
  await warehouseHeldByAnotherProcess(workspace)
  const running = Bun.spawn([
    process.execPath,
    '-e',
    'setInterval(() => {}, 60_000)',
    ...new ConnectorPids(workspace.connectorPidsPath).marker,
  ])
  onCleanup(() => running.kill('SIGKILL'))
  await writeFile(workspace.connectorPidsPath, `${running.pid}\n`)

  await expect(openTestEngine({ root })).rejects.toThrow('Could not set lock')
  running.kill('SIGTERM')
  await running.exited
  expect(running.signalCode).toBe('SIGTERM')
})

const SECRET = 'SUPERSECRETKEY123'

const keyed = defineConnector({
  id: 'keyed',
  name: 'Keyed',
  version: '0.0.0',
  description: 'test',
  hosts: [],
  configFields: [{ key: 'key', label: 'API key', type: 'secret' }],
  async discover() {
    return [{ name: 'events', syncMode: 'snapshot', primaryKey: ['id'], columns: { id: 'BIGINT' } }]
  },
  async *read() {
    yield { type: 'records', records: [{ id: 1 }, { id: 2 }] }
  },
})

async function whatIsLeftOf(engine: Engine, id: string) {
  const secrets = engine['options'].secrets
  const [file, tables, key] = await Promise.all([
    workspaceOf(engine).source(id),
    duckdbOf(engine).tables({ schema: id }),
    secrets.get(id, 'key'),
  ])
  return { file: file !== undefined, tables: tables.map((table) => table.table), key }
}

test("undoing a source's deletion brings back its definition, without its tables or its saved key", async () => {
  const connectors = [...builtInConnectors, keyed]
  const engine = await openTestEngine({
    connectors,
    launcher: new InProcessLauncher(connectors),
    secrets: memorySecrets(),
  })
  await engine.createSource(owner, { name: 'Keyed', connector: 'keyed', config: { key: SECRET } })
  expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')
  expect(await whatIsLeftOf(engine, 'keyed')).toEqual({ file: true, tables: ['events'], key: SECRET })

  const deleted = await engine.deleteSource(owner, 'keyed')
  await engine.undo(owner, { id: deleted.commit! })
  expect(await whatIsLeftOf(engine, 'keyed')).toEqual({ file: true, tables: [], key: null })
})

test("a change committed while the view reads the dashboard refuses the view's next save, never passes over it", async () => {
  const engine = await demoEngine()
  const workspace = workspaceOf(engine)
  const read = workspace.dashboard.bind(workspace)
  workspace.dashboard = async (id) => {
    const dashboard = await read(id)
    workspace.dashboard = read
    await engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'A colleague’s edit' })
    return dashboard
  }

  const view = await engine.dashboard(owner, 'sales')
  const save = engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Mine' }, { ifMatch: view.head! })
  await expect(save).rejects.toBeInstanceOf(StaleHead)
})
