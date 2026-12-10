import { changeNotesSince, type ConnectorSpec, type StreamExpectations } from '@etlo/connector-sdk'
import { type HostBinding, secretsSavedIn } from './connectors/host-binding.ts'
import {
  type ConnectorEntry,
  type ConnectorRegistry,
  readsWebsite,
  streamNamesOf,
} from './connectors/registry.ts'
import type { MetaDatabase } from './db/meta/index.ts'
import type { SourceDef } from './shared/types.ts'
import type { ConnectorFacts } from './sync/sync-service.ts'

export async function openSyncSession(
  connectors: ConnectorRegistry,
  binding: HostBinding,
  meta: MetaDatabase,
  source: SourceDef,
  signal: AbortSignal,
) {
  const declared = await connectors.get(source.connector)
  const secrets = secretsSavedIn(source.id)
  const access = await binding.access({ connector: declared, config: source.config, secrets })
  const options = { label: source.id, access, signal, browserPartition: source.id }
  const opened = await connectors.openSession(source.connector, options)
  const { connector, session, ctx, spec, readsSource } = opened
  try {
    const changeNotes = changeNotesSinceLastSync(meta, source.id, connector.id, spec)
    const expected = streamExpectations(meta, source.id, connector.id)
    return {
      connector,
      session,
      ctx,
      changeNotes,
      expected,
      readsSource,
      hasStreamTemplates: (spec?.streamTemplates.length ?? 0) > 0,
      approval: access.replication,
    }
  } catch (error) {
    await session.close()
    throw error
  }
}

function streamExpectations(meta: MetaDatabase, sourceId: string, connectorId: string) {
  const rows = meta.streamRecords.lastSyncedRecords(sourceId)
  const shapes = meta.responseShapes.get(connectorId)
  const expected = new Map<string, StreamExpectations>()
  for (const stream of new Set([...rows.keys(), ...shapes.keys()])) {
    const shape = shapes.get(stream)
    expected.set(stream, { rows: rows.get(stream) ?? 0, ...(shape ? { shape } : {}) })
  }
  return expected
}

function changeNotesSinceLastSync(
  meta: MetaDatabase,
  sourceId: string,
  connectorId: string,
  spec: ConnectorSpec | null,
) {
  if (!spec) return []
  const last = meta.sourceRuntime.syncedConnector(sourceId)
  if (last?.connector !== connectorId) return []
  return changeNotesSince(spec, last.version)
}

function agentCanEdit(entry: Pick<ConnectorEntry, 'origin' | 'spec'> | null | undefined) {
  return entry?.origin === 'project' && entry.spec !== null
}

export function connectorFacts(source: SourceDef, entry: ConnectorEntry | null): ConnectorFacts {
  return {
    name: entry?.name ?? source.connector,
    origin: entry?.origin ?? null,
    editable: agentCanEdit(entry),
    readsWebsite: entry?.info ? readsWebsite(entry.info.target) : false,
    streams: entry?.spec ? streamNamesOf(entry.spec) : [],
  }
}
