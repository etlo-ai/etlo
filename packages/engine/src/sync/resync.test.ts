import { UTC } from '@etlo/calendar'
import { defineConnector, noDial, type ConnectorContext, type StreamSchema } from '@etlo/connector-sdk'
import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DuckDB } from '../db/duckdb.ts'
import { MetaDatabase, SCHEDULER } from '../db/meta/index.ts'
import { Revisions } from '../db/revisions.ts'
import { loggerFor } from '../shared/log.ts'
import type { SourceDef } from '../shared/types.ts'
import { cleanup, InProcessLauncher, onCleanup } from '../testing/harness.ts'
import { Workspace } from '../workspace/workspace.ts'
import { DuckDBDestination } from './duckdb-destination.ts'
import { DEFAULT_MAX_SYNCS } from './limits.ts'
import { LocalRunner } from './local-runner.ts'
import { streamsToResync } from './resync.ts'
import { SyncLine } from './sync-line.ts'
import { SyncService, type ConnectorFacts } from './sync-service.ts'

afterEach(cleanup)

const source: SourceDef = {
  id: 'sales',
  name: 'Sales',
  connector: 'demo',
  config: {},
  streams: { note: { enabled: false } },
}

const streams = ['deal', 'company', 'note']

describe('the streams a resync reads again', () => {
  test("a source's are every stream it has synced that is on", () => {
    expect(streamsToResync(source, streams, 'the source')).toEqual(['deal', 'company'])
  })

  test("a stream's is that stream", () => {
    expect(streamsToResync(source, streams, { stream: 'company' })).toEqual(['company'])
  })

  test('a stream turned off is refused, saying to turn it on first', () => {
    expect(() => streamsToResync(source, streams, { stream: 'note' })).toThrow(
      "note is turned off in Sales, so it isn't read. Turn it on in the source's settings first; a resync after " +
        'that reads it from its start.',
    )
  })

  test('a stream the source never synced is refused, naming the ones it has', () => {
    expect(() => streamsToResync(source, streams, { stream: 'invoice' })).toThrow(
      'Sales has no stream "invoice" that it has synced, so there is nothing to read again. Its streams: ' +
        'deal, company.',
    )
  })

  test('a source with no stream on that has synced is refused, saying to sync it instead', () => {
    expect(() => streamsToResync(source, [], 'the source')).toThrow(
      'Sales has no stream that is on and has synced, so there is nothing to read again. Sync it instead.',
    )
  })
})

describe('resync hold', () => {
  const BUILT_IN: ConnectorFacts = {
    name: 'Scripted',
    origin: 'builtin',
    editable: false,
    readsWebsite: false,
    streams: [],
  }

  test('a sync started between a resync check and its write waits for the write', async () => {
    const root = await mkdtemp(join(tmpdir(), 'etlo-resync-hold-'))
    onCleanup(() => rm(root, { recursive: true, force: true }))
    const workspace = new Workspace(root)
    await workspace.init(UTC)
    await workspace.deleteSource('demo')
    await workspace.saveSource({ id: 'a', name: 'a', connector: 'scripted', config: {} })

    const meta = MetaDatabase.open(workspace.metadataPath)
    onCleanup(() => meta.close())
    const db = await DuckDB.open(workspace.databasePath)
    onCleanup(() => db.close())

    const opened: string[] = []
    const destination = new DuckDBDestination(db)
    const stream: StreamSchema = {
      name: 'events',
      primaryKey: ['id'],
      columns: { id: 'BIGINT' },
      syncMode: 'incremental',
    }
    const connector = defineConnector({
      id: 'scripted',
      name: 'Scripted',
      version: '0.0.0',
      description: 'test',
      hosts: [],
      configFields: [],
      discover: async () => [stream],
      async *read() {
        yield { type: 'records', records: [{ id: 1 }] }
        yield { type: 'checkpoint', state: { page: 1 } }
      },
    })
    const runner = new LocalRunner({
      destination,
      async open(def, signal) {
        opened.push(def.id)
        const ctx: ConnectorContext = {
          config: def.config,
          secrets: {},
          fetch,
          dial: noDial,
          log: () => {},
          debug: () => {},
          signal,
        }
        const launcher = new InProcessLauncher([connector])
        const session = await launcher.open(
          { kind: 'builtin', id: connector.id },
          {
            config: ctx.config,
            secrets: ctx.secrets,
            hosts: [],
            hostKeys: {},
            guard: { allowPrivateNetwork: false, networkAccess: 'public' as const },
            fileAccess: 'process' as const,
            limits: {},
          },
        )
        return {
          connector,
          session,
          ctx,
          changeNotes: [],
          readsSource: false,
          approval: { status: 'not-approved' as const },
        }
      },
      log: loggerFor(() => {}),
    })
    const service = new SyncService({
      workspace,
      runner,
      meta,
      revisions: new Revisions(db, meta),
      warehouse: db,
      state: destination.state,
      line: new SyncLine(DEFAULT_MAX_SYNCS),
      emit: () => {},
      log: loggerFor(() => {}),
      refresh: async () => {},
      connectorOf: async () => BUILT_IN,
      browserHostConnected: () => false,
      mask: async (texts) => texts,
    })
    onCleanup(() => service.close())

    expect((await service.sync('a', 'ada')).status).toBe('succeeded')
    const arrived = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const writeResync = destination.state.resync.bind(destination.state)
    let wroteResync = false
    destination.state.resync = async (sourceId, streams) => {
      arrived.resolve()
      await release.promise
      await writeResync(sourceId, streams)
      wroteResync = true
    }

    const asked = service.resync('a', { stream: 'events' }, 'bob')
    await arrived.promise
    const scheduled = service.sync('a', SCHEDULER)
    expect(service.isSyncing('a')).toBe(false)
    expect((await scheduled).status).toBe('stopped')
    expect(opened).toEqual(['a'])

    release.resolve()
    expect(await asked).toEqual({ streams: ['events'] })
    expect(wroteResync).toBe(true)
    expect(service.isSyncing('a')).toBe(true)
    expect((await service.sync('a', 'ada')).status).toBe('succeeded')
    expect(opened).toEqual(['a', 'a'])
  })
})
