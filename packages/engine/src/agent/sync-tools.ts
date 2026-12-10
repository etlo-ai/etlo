import { formatDuration } from '@etlo/connector-sdk'
import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { FinishedRun, SyncProgress } from '../sync/sync-service.ts'
import { offStreamsField, within } from './source-tools.ts'

export const SYNCING = `Syncing:
- sync_source starts a background sync; sync_status(sourceId, waitSeconds) waits up to 60 s once instead of polling. Before debugging slow/failed syncs, managing schedules/stalls, enabling streamsOff, or configuring database source tables/cursors, call read_guide({ topic: "syncing" }). Caveat numbers from syncing, failed, stalled, or partial sources.`

export const SYNCING_GUIDE = `Syncing, schedules, database sources, and debugging:
- Background runs: sync_source starts a sync and returns immediately; stop_sync cancels a running sync (stopping chat does not). sync_status reports running progress, last status (succeeded, partial, failed, stopped, stalled, interrupted), notes, warnings, per-stream timings, schedulePaused, and streamsOff. Pass sourceId + waitSeconds (up to 60) once to wait instead of polling in a loop; if still running when wait ends, tell the user and continue.
- Debugging: read sync_status notes/warnings first, then sync_trace (per-stream/partition request vs wait time, retries, schema drift, latest requests) and sync_history (check whether failure is new or recurring; pass runId to sync_history and sync_trace for full details). Answer from trace evidence before changing spec settings.
- Fix with agent (failed stream): determine whether the connector spec caused it (wrong path, field, pagination) — if so, fix that stream alone with save_stream, test it, and explain the change. If external (sign-in, outage, rate limit), explain and change nothing.
- Disabled streams & stalls: if a requested table is in streamsOff (get_project/sync_status), enable it with set_source_streams and run sync_source instead of saying data is missing. Streams making no progress fail with "no progress" and remaining streams continue; stalls outside a stream stop the sync keeping committed rows. Three consecutive stalls set schedulePaused until manual sync_source — tell the user rather than retrying in a loop.
- Partial data visibility: merge, append, and append_history rows are queryable as committed during a sync; overwrite streams keep previous contents until done. Stopped/failed syncs keep committed rows and incremental streams resume from there. Always caveat numbers when answering from a syncing, stopped, stalled, or failed source, or failed/skipped streams of a partial sync.
- Database sources (Postgres): users add them via Data › Add source (add_source is refused because the user confirms host/credentials and ticks tables); suggest schema.table names that fit their question. On saved database sources, use list_source_tables to inspect tables, set_source_streams to toggle them, and set_table_cursor to enable incremental syncs (propose a column from cursorCandidates such as updated_at, wait for user agreement and confirmation it is set on every insert/update). You have no direct DB connection — query only synced DuckDB tables.`

export const SYNCING_MEMBER = `Syncing:
- Syncs are admin-managed. Check sync_status (pass sourceId + waitSeconds up to 60 once to wait on a running sync) and sync_history; if a table is in streamsOff or schedulePaused, tell the user to ask an admin. Caveat numbers from syncing, failed, stalled, or partial sources.`

const TRACE_ENTRIES = 100

const HISTORY_RUNS = 20

const MAX_WAIT_SECONDS = 60

function runSummary(run: FinishedRun) {
  const { id, status, startedBy, startedAt, finishedAt, records, error } = run
  const firstLine = error?.split('\n')[0]
  return { id, status, startedBy, startedAt, finishedAt, records, ...(firstLine ? { error: firstLine } : {}) }
}

function progressForAgent(progress: SyncProgress) {
  const { notes, ...rest } = progress
  const elapsed = formatDuration(Date.now() - Date.parse(progress.startedAt))
  return { ...rest, elapsed, ...(notes.length > 0 ? { notes } : {}) }
}

async function maybeWaitForSync(
  engine: Engine,
  principal: Principal,
  sourceId: string | undefined,
  waitSeconds: number | undefined,
  abortSignal: AbortSignal | undefined,
) {
  if (waitSeconds !== undefined && waitSeconds > 0) {
    if (!sourceId) {
      throw new Error("Send sourceId with waitSeconds to wait for one source's sync.")
    }
    await engine.waitForSync(principal, sourceId, Math.round(waitSeconds * 1_000), abortSignal)
    return
  }
  if (sourceId) await engine.source(principal, sourceId)
}

export function syncTools(engine: Engine, principal: Principal) {
  return {
    sync_source: tool({
      description:
        'Start syncing a source in the background and return right away; follow it with sync_status (pass waitSeconds when you need the result). ' +
        'Only needed when the user asks for fresh data.',
      inputSchema: z.object({ sourceId: z.string() }),
      execute: async ({ sourceId }) => {
        const { started } = await engine.startSync(principal, sourceId)
        return started
          ? {
              started: true,
              note: `Syncing in the background. Call sync_status with sourceId and waitSeconds (up to ${MAX_WAIT_SECONDS}) to wait for it, or without waitSeconds to check progress right away.`,
            }
          : {
              started: false,
              note: `This source was already syncing; that sync carries on. Call sync_status with sourceId and waitSeconds (up to ${MAX_WAIT_SECONDS}) to wait for it.`,
            }
      },
    }),

    sync_status: tool({
      description:
        'For every source (or one): whether it is syncing and how far along (records, pages, elapsed time and ' +
        "the connector's notes so far), how its last finished sync ended (succeeded, partial, failed, stopped, " +
        'stalled or interrupted) with records read and when, its warnings, notes, and per stream how it ended ' +
        '(succeeded, failed, or skipped since its parent failed, with the error) and its time, when its schedule ' +
        "next syncs it (nextSyncAt) or that the schedule is paused after repeated stalls, and its tables' row counts. " +
        `Pass waitSeconds (up to ${MAX_WAIT_SECONDS}) with sourceId to wait for a running sync to end in one call instead of polling.`,
      inputSchema: z.object({
        sourceId: z.string().optional().describe('One source; omit for all'),
        waitSeconds: z
          .number()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(
            `Seconds to wait for the source's running sync to finish (up to ${MAX_WAIT_SECONDS}) before returning its status; requires sourceId.`,
          ),
      }),
      execute: async ({ sourceId, waitSeconds }, { abortSignal }) => {
        await maybeWaitForSync(engine, principal, sourceId, waitSeconds, abortSignal)
        const statuses = (await engine.sourceStatuses(principal)).filter(
          (s) => !sourceId || s.id === sourceId,
        )
        return statuses.map((s) => ({
          id: s.id,
          name: s.name,
          syncing: s.syncing,
          ...(s.progress ? { progress: progressForAgent(s.progress) } : {}),
          lastSync: s.lastRun,
          syncedAt: s.syncedAt,
          ...offStreamsField(s),
          ...(s.nextSyncAt ? { nextSyncAt: s.nextSyncAt } : {}),
          ...(s.schedulePaused
            ? {
                schedulePaused: true,
                note: 'Schedule paused after repeated stalled syncs; sync_source resumes it.',
              }
            : {}),
          tables: s.tables.map((t) => ({ table: t.name, rows: t.rows })),
        }))
      },
    }),

    sync_history: tool({
      description:
        "A source's finished syncs, newest first: for each its id, how it ended (succeeded, partial: some " +
        'streams failed and the others synced, failed, stopped, stalled or interrupted), who started it (or the scheduler), when it started and finished, the records it ' +
        'read and the first line of its error. With runId, that one sync in full, as sync_status shows the last: ' +
        'its error, warnings, notes, time per stream and the most memory its connector used (peakMemoryBytes).',
      inputSchema: z.object({
        sourceId: z.string(),
        runId: z.string().optional().describe('One sync in full, by the id this list or sync_status gives'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe(`How many syncs to list; default ${HISTORY_RUNS}`),
      }),
      execute: async ({ sourceId, runId, limit = HISTORY_RUNS }) => {
        if (runId) return engine.syncRun(principal, sourceId, runId)
        const runs = await engine.syncHistory(principal, sourceId, limit)
        return runs.map(runSummary)
      },
    }),

    sync_trace: tool({
      description:
        "The trace of a source's last finished sync, or of an earlier one by runId (only the latest few keep one): " +
        'per stream and partition (slowest first) its requests and ' +
        'their time, retries and waits; per stream the unknown fields (sent by the API, read by no part of the spec) ' +
        "and drifted columns (a value its type can't hold) it met, which the stream's schemaDrift kept, dropped or " +
        'failed on; its latest entries in order (requests with method, URL without query string, status and time; ' +
        'retries with their reason; waits with their reason and length; moves to a partition or time window; the ' +
        'first record with each unknown field or drifted column); and records and pages over time.',
      inputSchema: z.object({
        sourceId: z.string(),
        runId: z
          .string()
          .optional()
          .describe('An earlier sync, by the id sync_history gives; default the last'),
        stream: z.string().optional().describe("Only this stream's entries"),
        entries: z
          .number()
          .int()
          .min(0)
          .max(1000)
          .optional()
          .describe(`How many of the latest entries to return; default ${TRACE_ENTRIES}`),
      }),
      execute: async ({ sourceId, runId, stream, entries = TRACE_ENTRIES }) => {
        const trace = await engine.syncTrace(principal, sourceId, runId)
        const none = runId
          ? 'No trace was kept for this sync: only the latest few syncs of a source keep one.'
          : 'No sync of this source has finished since traces were kept.'
        if (!trace) return { trace: null, note: none }
        const matching = trace.entries.filter((entry) => !stream || entry.stream === stream)
        const latest = entries === 0 ? [] : matching.slice(-entries)
        return { ...trace, entries: latest, earlierEntries: matching.length - latest.length }
      },
    }),

    stop_sync: tool({
      description:
        'Stop a running sync. Rows it already committed stay queryable and the next sync resumes from them; ' +
        "an overwrite stream that hadn't finished keeps its previous table. Waits up to 15 seconds for the sync to wind down.",
      inputSchema: z.object({ sourceId: z.string() }),
      execute: async ({ sourceId }) => {
        await engine.source(principal, sourceId)
        if (!engine.isSyncing(principal, sourceId)) {
          return { stopped: false, note: 'This source was not syncing.' }
        }
        const outcome = await within(engine.stopSync(principal, sourceId), 15_000)
        if (outcome === undefined) {
          return { stopped: true, note: 'Stop requested; it is still winding down. Check sync_status.' }
        }
        if (outcome === null) {
          return { stopped: false, note: 'The sync had already ended. Check sync_status.' }
        }
        return {
          stopped: outcome.status === 'stopped' || outcome.status === 'stalled',
          status: outcome.status,
          records: outcome.records,
          changedTables: outcome.changedTables,
          ...(outcome.error ? { error: outcome.error } : {}),
        }
      },
    }),
  }
}
