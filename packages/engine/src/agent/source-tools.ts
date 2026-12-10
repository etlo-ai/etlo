import { fieldDefault, fieldShown } from '@etlo/connector-sdk'
import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { SourceDef } from '../shared/types.ts'
import {
  cursorsAfter,
  cursorsSettingOf,
  sourceTablesForAgent,
  tablesAfter,
  tablesSettingOf,
} from './database-tables.ts'

type PathsRefused = 'named' | 'named-or-required'

export async function rejectPathSettings(
  engine: Engine,
  principal: Principal,
  connectorId: string,
  config: Record<string, unknown>,
  refused: PathsRefused,
) {
  const connector = await engine.connectorDetail(principal, connectorId)
  const fields = connector.configFields
  const shown = fieldShown(fields, (field) => String(config[field.key] ?? fieldDefault(field) ?? ''))
  const named = Object.keys(config)
  const paths = fields.filter(
    (field) =>
      field.type === 'path' &&
      (named.includes(field.key) || (refused === 'named-or-required' && field.required && shown(field))),
  )
  if (paths.length > 0) {
    const labels = paths.map((field) => field.label).join(', ')
    throw new Error(
      `${connector.name} reads a file on this computer (${labels}), and file paths can't be set by the agent. ` +
        'Ask the user to add it with the Add source button, where they pick the file.',
    )
  }
  return connector
}

export function within<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const settle = (fn: () => void) => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      fn()
    }
    const onAbort = () => settle(() => resolve(undefined))
    const timer = setTimeout(onAbort, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
    promise.then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    )
  })
}

type ListedConnector = Awaited<ReturnType<Engine['connectorList']>>[number]

const FIRST_SYNC_WAIT_MS = 60_000

const PROGRESS_TICK_MS = 1_000

function streamsOff(source: SourceDef) {
  return Object.entries(source.streams ?? {})
    .filter(([, config]) => config.enabled === false)
    .map(([name]) => name)
}

function streamsOn(source: SourceDef) {
  return Object.entries(source.streams ?? {})
    .filter(([, config]) => config.enabled === true)
    .map(([name]) => name)
}

export function offStreamsField(source: SourceDef) {
  const off = streamsOff(source)
  return off.length > 0 ? { streamsOff: off } : {}
}

async function defaultOnStreams(
  engine: Engine,
  principal: Principal,
  connector: ListedConnector,
  config: Record<string, unknown>,
  signal?: AbortSignal,
) {
  if (connector.hasStreamTemplates) {
    const discovered = await engine.sourceStreams(principal, { connector: connector.id, config }, signal)
    if (discovered.status === 'loaded') {
      return discovered.streams.filter((stream) => stream.defaultSelected).map((stream) => stream.name)
    }
  }
  return connector.streams?.map((stream) => stream.name) ?? []
}

function pickedStreams(defaultOn: string[], picked: string[]) {
  const others = defaultOn.filter((name) => !picked.includes(name))
  return Object.fromEntries([
    ...others.map((name) => [name, { enabled: false }]),
    ...picked.map((name) => [name, { enabled: true }]),
  ])
}

function addedStreams(connector: ListedConnector, source: SourceDef, picked: string[] | undefined) {
  const off = streamsOff(source)
  if (picked !== undefined) return [...new Set(picked)].filter((name) => !off.includes(name))
  if (connector.streams === null) return null
  const staticOn = connector.streams.map((stream) => stream.name).filter((name) => !off.includes(name))
  return [...new Set([...staticOn, ...streamsOn(source)])]
}

interface AddedSource {
  id: string
  name: string
  schema: string
  streams: string[] | null
  streamsOff: string[]
}

async function* followFirstSync(
  engine: Engine,
  principal: Principal,
  added: AddedSource,
  signal?: AbortSignal,
) {
  const sync = engine.sync(principal, added.id)
  const deadline = Date.now() + FIRST_SYNC_WAIT_MS
  let shown = ''
  for (;;) {
    const outcome = await within(sync, PROGRESS_TICK_MS, signal)
    if (outcome) {
      const { status, records, changedTables: tables, error } = outcome
      yield { status: 'added' as const, ...added, firstSync: { status, records, tables, error } }
      return
    }
    if (signal?.aborted || Date.now() >= deadline) {
      yield { status: 'added' as const, ...added, firstSync: { status: 'still running' as const } }
      return
    }
    const progress = engine.syncProgress(added.id)
    if (!progress) continue
    const { stream, streamsDone, streamsTotal, records } = progress
    const update = {
      status: 'syncing' as const,
      ...added,
      progress: { stream, streamsDone, streamsTotal, records },
    }
    const key = JSON.stringify(update)
    if (key === shown) continue
    shown = key
    yield update
  }
}

export function sourceTools(engine: Engine, principal: Principal) {
  const inTurn = { changes: engine.turnChanges }
  return {
    add_source: tool({
      description:
        "Add a source using a connector by its id, the project's own, a built-in or a community one (@author/slug), and start " +
        'its first sync (waits up to a minute for it; a longer sync carries on in the background). A community ' +
        'connector is copied into the project with the source, as its own connector that remembers where it came from, ' +
        "picking an unused local id if needed. Missing values fall back to the connector's " +
        "test settings. You cannot confirm a host typed into a setting in full (a self-hosted tool's address); only " +
        'the user can, so such a source is refused until the user adds it with Add source on the Data page.',
      inputSchema: z.object({
        connector: z.string(),
        name: z.string(),
        config: z
          .looseObject({})
          .optional()
          .describe(
            "Settings by key matching the connector's configFields (arrays of entry objects for structured_list settings).",
          ),
        scheduleMinutes: z.number().int().positive().optional(),
        streams: z
          .array(z.string())
          .optional()
          .describe(
            "The connector's streams to sync, by name (static, discovered, or template streams), when the request needs only some; other default-on streams are turned off. Leave out to keep each stream's default selection.",
          ),
      }),
      execute: async function* ({ connector, name, config, scheduleMinutes, streams }, { abortSignal }) {
        const detail = await rejectPathSettings(
          engine,
          principal,
          connector,
          config ?? {},
          'named-or-required',
        )
        const picked = streams
          ? {
              streams: pickedStreams(
                await defaultOnStreams(engine, principal, detail, config ?? {}, abortSignal),
                streams,
              ),
            }
          : {}
        const input = { name, config: config ?? {}, scheduleMinutes, ...picked }
        const create = () => {
          if (detail.origin === 'community') {
            return engine.addFromCommunity(principal, connector, input, inTurn)
          }
          return engine.createSource(principal, { ...input, connector }, inTurn)
        }
        const created = await create()
        const source = created.result
        const left = streamsOff(source)
        const syncing = addedStreams(detail, source, streams)
        const added = {
          id: source.id,
          name: source.name,
          schema: source.id,
          streams: syncing,
          streamsOff: left,
        }
        yield* followFirstSync(engine, principal, added, abortSignal)
      },
    }),

    list_source_tables: tool({
      description:
        "List the tables in a database source's database (a Postgres source), read with the source's saved " +
        'settings from its catalog, never its rows: each as schema.table, whether the source reads it, its kind ' +
        '(table, view, partitioned table), estimated rows and size in bytes, whether its role may read it, whether ' +
        'it has a primary key, and its cursor candidates. Turn tables on or off with set_source_streams.',
      inputSchema: z.object({ sourceId: z.string() }),
      execute: async ({ sourceId }, { abortSignal }) => {
        const source = await engine.source(principal, sourceId)
        const signal = abortSignal ?? new AbortController().signal
        return { id: source.id, tables: await sourceTablesForAgent(engine, principal, source, signal) }
      },
    }),

    set_table_cursor: tool({
      description:
        "Name the cursor column of a table a database source reads (a Postgres source), or clear it with null. A table with a cursor is read whole once, then each sync reads only its rows whose cursor moved past the last one read, and merges them on the table's primary key; a table without one is read whole on every sync. Pick a column from the table's cursorCandidates in list_source_tables; it needs a primary key. Refused for a table the source doesn't read.",
      inputSchema: z.object({
        sourceId: z.string(),
        table: z.string().describe('The table, as schema.table, as list_source_tables lists it.'),
        cursor: z
          .string()
          .nullable()
          .describe('The column, or null to read the table whole on every sync again.'),
      }),
      execute: async ({ sourceId, table, cursor }) => {
        const source = await engine.source(principal, sourceId)
        const tables = await tablesSettingOf(engine, principal, source.connector)
        const cursors = await cursorsSettingOf(engine, principal, source.connector)
        if (!tables || !cursors) {
          throw new Error(
            `${source.name} reads streams, not a database's tables, so it has no cursor columns.`,
          )
        }
        const config = { [cursors.key]: cursorsAfter(source, { tables, cursors }, { table, cursor }) }
        const { result } = await engine.editSource(principal, sourceId, { config }, inTurn)
        const note =
          cursor === null
            ? `${table} is read whole on every sync from the next one.`
            : `Ask the user to confirm that every insert and update sets ${cursor} on ${table}: a row changed without it is missed until the table is next read whole. The next sync reads the table whole once, then only the rows past the cursor.`
        return { id: result.id, table, cursor, note }
      },
    }),

    set_source_streams: tool({
      description:
        "Turn a saved source's streams on or off by name (including discovered and template streams); the ones not " +
        'named keep their setting. A stream turned on has no table until the next sync, so follow with sync_source ' +
        'when the user needs its data now. A stream turned off keeps its table. Refused for a stream a static ' +
        "connector hasn't, and for turning the last one off. A database source's streams are its tables, named " +
        'schema.table as list_source_tables lists them.',
      inputSchema: z.object({
        sourceId: z.string(),
        on: z.array(z.string()).optional(),
        off: z.array(z.string()).optional(),
      }),
      execute: async ({ sourceId, on = [], off = [] }) => {
        if (on.length === 0 && off.length === 0) throw new Error('Name at least one stream in on or off.')
        const both = on.filter((stream) => off.includes(stream))
        if (both.length > 0) throw new Error(`Name ${both.join(', ')} in on or in off, not in both.`)
        const source = await engine.source(principal, sourceId)
        const field = await tablesSettingOf(engine, principal, source.connector)
        if (field) {
          const config = { [field.key]: tablesAfter(source, field, { on, off }) }
          const { result } = await engine.editSource(principal, sourceId, { config }, inTurn)
          return {
            id: result.id,
            tables: result.config[field.key],
            note: 'A table turned on is read from the next sync, and one turned off keeps its table; sync_source starts one now.',
          }
        }
        const streams = Object.fromEntries([
          ...off.map((stream) => [stream, { enabled: false }]),
          ...on.map((stream) => [stream, { enabled: true }]),
        ])
        const { result } = await engine.editSource(principal, sourceId, { config: {}, streams }, inTurn)
        const onNow = streamsOn(result)
        return {
          id: result.id,
          ...(onNow.length > 0 ? { streamsOn: onNow } : {}),
          streamsOff: streamsOff(result),
          note: 'Applies from the next sync; sync_source starts one now.',
        }
      },
    }),

    delete_source: tool({
      description:
        'Delete a source: its settings, synced tables, sync history and saved credentials. ' +
        'Refused while a model or dashboard reads its tables: change or delete those first. ' +
        'Undo restores only its settings; the data has to sync again and the user has to enter its credentials again. ' +
        'leftInItsDatabase lists what Etlo made in a database it could not drop (a replication slot, a ' +
        'publication), each with the statement that drops it: tell the user.',
      inputSchema: z.object({ sourceId: z.string() }),
      execute: async ({ sourceId }) => {
        const { left } = await engine.deleteSource(principal, sourceId, inTurn)
        return { deleted: sourceId, leftInItsDatabase: left }
      },
    }),
  }
}
