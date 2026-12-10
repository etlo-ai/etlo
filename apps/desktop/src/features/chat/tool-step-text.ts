import { formatDurationMs, formatRowCount } from '~/features/data/sql/sql-diagnostics-model'
import type { AgentUIMessage } from '~/lib/engine'
import { plural } from '~/lib/format'

type ToolPart = Extract<AgentUIMessage['parts'][number], { type: `tool-${string}` }>

export type DraftEditPart = Extract<
  ToolPart,
  {
    type:
      | 'tool-add_block'
      | 'tool-update_block'
      | 'tool-move_block'
      | 'tool-remove_block'
      | 'tool-set_dashboard'
      | 'tool-set_filter'
      | 'tool-remove_filter'
  }
>

export function firstLine(sql: string) {
  const line = (sql.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ')
  return line.length > 60 ? `${line.slice(0, 60)}…` : line
}

export function lineageTitle(input: { table?: string; column?: string } | undefined, running: boolean) {
  const target = input?.column ? `${input.table ?? '…'}.${input.column}` : (input?.table ?? '…')
  return `${running ? 'Tracing' : 'Traced'} lineage for ${target}`
}

export function readUrlTitle(url: string | undefined, running: boolean, truncated: boolean) {
  // AI SDK: a tool's input streams in as partial JSON, so the URL may not parse yet.
  const raw = url ?? ''
  const host = URL.canParse(raw) ? new URL(raw).hostname : raw
  return running ? `Reading ${host}` : `Read ${host}${truncated ? ' (truncated)' : ''}`
}

export function projectContextStepTitle(done: boolean, status: 'saved' | 'cleared' | undefined) {
  if (!done) return 'Saving project context'
  return status === 'cleared' ? 'Cleared project context' : 'Saved project context'
}

type SaveModelOutput = Extract<
  Extract<ToolPart, { type: 'tool-save_model' }>,
  { state: 'output-available' }
>['output']

function modelTimingNote(modelName: string, output: SaveModelOutput): string | null {
  const entry = output.cost?.models.find((item) => item.name === modelName)
  if (!entry) return null
  if (typeof entry.earlierBuildMs === 'number' && entry.earlierBuildMs !== entry.buildMs) {
    return `${formatDurationMs(entry.earlierBuildMs)} → ${formatDurationMs(entry.buildMs)}`
  }
  return formatDurationMs(entry.buildMs)
}

export function saveModelStepTitle(name: string | undefined, output: SaveModelOutput | undefined) {
  if (!output) return `Saving models.${name ?? '…'}`
  const modelName = name ?? output.table.replace(/^models\./, '')
  const timing = modelTimingNote(modelName, output)
  const meta = [`${formatRowCount(output.rows)} rows`, timing].filter((part) => part !== null).join(' · ')
  return `Saved ${output.table} (${meta})`
}

export function saveModelStepMeta(output: SaveModelOutput | undefined): string | null {
  if (!output) return null
  const parts: string[] = []
  if (output.rowCount?.kind === 'existed' && output.rowCount.rowsBefore !== output.rowCount.rowsAfter) {
    parts.push(
      `${formatRowCount(output.rowCount.rowsBefore)} → ${formatRowCount(output.rowCount.rowsAfter)} rows`,
    )
  }
  if (output.partitionBy) parts.push(`partitioned by ${output.partitionBy}`)
  if (output.lintWarnings && output.lintWarnings.length > 0) {
    parts.push(plural(output.lintWarnings.length, 'suggestion'))
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

export function parseReasoning(text: string, running: boolean) {
  const m = /^\*\*(.+?)\*\*\s*/.exec(text)
  const short = !m && text.length <= 160 && !text.includes('\n')
  return {
    short,
    title: short ? text : running ? 'Thinking' : 'Thought',
    heading: m?.[1],
    body: m ? text.slice(m[0].length) : text,
  }
}

const METRIC_VERBS = {
  'tool-save_metric': ['Saving', 'Saved'],
  'tool-delete_metric': ['Deleting', 'Deleted'],
  'tool-query_metric': ['Querying', 'Queried'],
} as const

export function metricStepTitle(
  type: 'tool-list_metrics' | 'tool-save_metric' | 'tool-delete_metric' | 'tool-query_metric',
  input: { id?: string; metric?: string } | undefined,
  running: boolean,
) {
  if (type === 'tool-list_metrics') {
    if (running) return 'Reading metrics'
    return input?.id ? `Read metric ${input.id}` : 'Listed metrics'
  }
  const [active, done] = METRIC_VERBS[type]
  const target = (type === 'tool-query_metric' ? input?.metric : input?.id) ?? '…'
  return `${running ? active : done} metric ${target}`
}

function addBlockLabel(part: Extract<DraftEditPart, { type: 'tool-add_block' }>, named: string | undefined) {
  if (named) return named
  const block = part.input?.block
  const title = block && 'title' in block ? block.title : undefined
  return title ? `"${title}"` : 'a block'
}

function draftEditWhat(part: DraftEditPart, named: string | undefined) {
  switch (part.type) {
    case 'tool-add_block':
      return `added ${addBlockLabel(part, named)}`
    case 'tool-update_block':
      return `changed ${named ?? 'a block'}`
    case 'tool-move_block':
      return `moved ${named ?? 'a block'}`
    case 'tool-remove_block':
      return `removed ${named ?? 'a block'}`
    case 'tool-set_dashboard':
      return 'set the dashboard'
    case 'tool-set_filter': {
      const label = part.input?.filter?.label
      return `set the ${label ? `"${label}" ` : ''}filter`
    }
    case 'tool-remove_filter':
      return `removed ${named ? `the ${named} filter` : 'a filter'}`
  }
}

export function draftEditTitle(part: DraftEditPart, running: boolean) {
  const output = part.state === 'output-available' ? part.output : undefined
  const refused = output !== undefined && !output.applied
  const named = output?.applied ? `"${output.title}"` : undefined
  const what = draftEditWhat(part, named)
  if (running) return `Draft: ${what}…`
  return refused ? `Draft: ${what}, refused` : `Draft: ${what}`
}

export function sourceStreamsTitle(
  input:
    | { on?: readonly (string | undefined)[]; off?: readonly (string | undefined)[]; sourceId?: string }
    | undefined,
  done: boolean,
) {
  const on = input?.on ?? []
  const off = input?.off ?? []
  const changes = [on.length > 0 && `on ${on.join(', ')}`, off.length > 0 && `off ${off.join(', ')}`]
    .filter(Boolean)
    .join(' and ')
  return `${done ? 'Turned' : 'Turning'} ${changes} in ${input?.sourceId ?? ''}`
}

export function tableCursorTitle(
  input: { table?: string; cursor?: string | null } | undefined,
  done: boolean,
) {
  const table = input?.table ?? ''
  if (input?.cursor === null) return `${done ? 'Cleared' : 'Clearing'} the cursor column of ${table}`
  return `${done ? 'Set' : 'Setting'} the cursor column of ${table} to ${input?.cursor ?? ''}`
}

export function syncSourceTitle(sourceId: string | undefined, done: boolean, started: boolean | undefined) {
  if (!done) return `Starting a sync of ${sourceId ?? ''}`
  return started ? `Started syncing ${sourceId}` : `${sourceId} was already syncing`
}

export function stopSyncTitle(sourceId: string | undefined, done: boolean, stopped: boolean | undefined) {
  if (!done) return `Stopping the sync of ${sourceId ?? ''}`
  return stopped ? `Stopped syncing ${sourceId}` : `${sourceId} was not syncing`
}

export type FolderToolPart = Extract<
  ToolPart,
  { type: 'tool-save_dashboard_folder' | 'tool-move_dashboard_to_folder' | 'tool-delete_dashboard_folder' }
>

function saveFolderVerb(updating: boolean, done: boolean) {
  if (updating) return done ? 'Updated' : 'Updating'
  return done ? 'Created' : 'Creating'
}

function savedFolderName(part: Extract<FolderToolPart, { type: 'tool-save_dashboard_folder' }>) {
  if (part.state !== 'output-available' || part.preliminary) return undefined
  return part.output?.folder?.name
}

function saveFolderStepTitle(
  part: Extract<FolderToolPart, { type: 'tool-save_dashboard_folder' }>,
  done: boolean,
) {
  const input = part.input
  const label = savedFolderName(part) ?? input?.name ?? input?.id
  const verb = saveFolderVerb(input?.id !== undefined, done)
  return label ? `${verb} folder ${label}` : `${verb} folder`
}

function moveFolderStepTitle(
  part: Extract<FolderToolPart, { type: 'tool-move_dashboard_to_folder' }>,
  done: boolean,
) {
  const dashboard = part.input?.dashboardId ?? '…'
  const target = part.input?.folderId
  if (target === null) return `${done ? 'Removed' : 'Removing'} ${dashboard} from folder`
  return `${done ? 'Moved' : 'Moving'} ${dashboard} to ${target ?? 'folder'}`
}

export function folderStepTitle(part: FolderToolPart, done: boolean) {
  switch (part.type) {
    case 'tool-save_dashboard_folder':
      return saveFolderStepTitle(part, done)
    case 'tool-move_dashboard_to_folder':
      return moveFolderStepTitle(part, done)
    case 'tool-delete_dashboard_folder':
      return `${done ? 'Removed' : 'Removing'} folder ${part.input?.id ?? ''}`.trim()
  }
}
