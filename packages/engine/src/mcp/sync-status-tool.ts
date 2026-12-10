import { formatDuration } from '@etlo/connector-sdk'
import { z } from 'zod'
import type { SourceOverview, SyncProgress } from '../sync/sync-overview.ts'
import type { McpServerTool } from './tools.ts'
import { streamsOff } from './workspace-tools.ts'

function progressOf(progress: SyncProgress, now: Date) {
  const { notes, ...rest } = progress
  const elapsed = formatDuration(now.getTime() - Date.parse(progress.startedAt))
  return { ...rest, elapsed, ...(notes.length > 0 ? { notes } : {}) }
}

function syncStatusOf(source: SourceOverview, now: Date) {
  return {
    id: source.id,
    name: source.name,
    state: source.state,
    schedule: source.schedule ?? null,
    syncing: source.syncing,
    ...(source.progress ? { progress: progressOf(source.progress, now) } : {}),
    syncedAt: source.syncedAt,
    lastSync: source.lastRun,
    streamHealth: source.streamHealth,
    ...streamsOff(source),
    ...(source.nextSyncAt ? { nextSyncAt: source.nextSyncAt } : {}),
    ...(source.schedulePaused
      ? {
          schedulePaused: true,
          note: 'The schedule is paused after repeated stalled syncs; someone who manages the workspace can resume it in Etlo.',
        }
      : {}),
    tables: source.tables.map((table) => ({
      table: table.name,
      rows: table.rows,
      stream: table.stream,
      lastSucceededAt: table.updatedAt,
    })),
  }
}

const syncStatusInput = z.object({
  sourceId: z.string().optional().describe('One source id; omit for every source'),
})

export const syncStatusTool: McpServerTool<typeof syncStatusInput> = {
  name: 'sync_status',
  description:
    'Sync health per source (or one): its source status, each stream health with its last error, the schedule and when it next syncs or that it is paused, whether it is syncing now and how far along, how its last sync ended (with warnings and notes), and per table the row count and last successful sync. Check it before trusting a number that looks off.',
  inputSchema: syncStatusInput,
  async execute({ sourceId }, { engine, caller: { principal }, now }) {
    if (sourceId !== undefined) await engine.source(principal, sourceId)
    const sources = await engine.sourceStatuses(principal)
    return {
      sources: sources
        .filter((source) => sourceId === undefined || source.id === sourceId)
        .map((source) => syncStatusOf(source, now)),
    }
  },
}
