import { getToolName, isToolUIPart } from 'ai'
import type { AgentUIMessage } from './agent.ts'
import { latestUserIndex } from './message-context.ts'

const STUB_THRESHOLD_CHARS = 1_000
const MAX_LISTED = 8

const READ_ONLY_TOOLS = new Set([
  'list_tables',
  'run_query',
  'get_project',
  'get_dashboard',
  'get_draft',
  'get_model',
  'get_lineage',
  'list_metrics',
  'query_metric',
  'get_connector',
  'get_stream',
  'connector_reference',
  'theme_reference',
  'read_guide',
  'sync_status',
  'sync_history',
  'sync_trace',
  'list_source_tables',
  'read_url',
  'search_community',
  'list_requests',
  'read_response',
  'read_page',
])

interface ToolResultStub {
  omitted: true
  tool: string
  summary: string
  originalChars: number
  note: string
}

function stubNote(tool: string) {
  if (READ_ONLY_TOOLS.has(tool)) {
    return `Earlier turn's ${tool} result omitted to save context. Call ${tool} again if you need the full result.`
  }
  return `Earlier turn's ${tool} result omitted to save context. Do not re-call this write tool; use a read tool if you need the current state.`
}

export function stubEarlierToolResults(messages: AgentUIMessage[]): AgentUIMessage[] {
  const cutoff = latestUserIndex(messages)
  if (cutoff <= 0) return messages
  return messages.map((message, index) => (index < cutoff ? stubMessage(message) : message))
}

function stubMessage(message: AgentUIMessage): AgentUIMessage {
  if (message.role !== 'assistant') return message
  let changed = false
  const parts = message.parts.map((part) => {
    const stubbed = stubPart(part)
    if (stubbed !== part) changed = true
    return stubbed
  })
  return changed ? { ...message, parts } : message
}

function stubPart(part: AgentUIMessage['parts'][number]): AgentUIMessage['parts'][number] {
  if (!isToolUIPart(part) || part.state !== 'output-available') return part
  const serialized = serializeOutput(part.output)
  if (serialized.length <= STUB_THRESHOLD_CHARS) return part
  const tool = getToolName(part)
  const stub: ToolResultStub = {
    omitted: true,
    tool,
    summary: summarize(tool, part.output),
    originalChars: serialized.length,
    note: stubNote(tool),
  }
  return { ...part, output: stub } as AgentUIMessage['parts'][number]
}

function serializeOutput(output: unknown) {
  return typeof output === 'string' ? output : JSON.stringify(output ?? null)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function countOf(value: unknown) {
  return Array.isArray(value) ? value.length : undefined
}

function stringField(record: Record<string, unknown>, key: string) {
  const value = record[key]
  return typeof value === 'string' ? value : undefined
}

function summarize(tool: string, output: unknown): string {
  return summarizeByTool(tool, output) ?? summarizeGeneric(output)
}

function summarizeByTool(tool: string, output: unknown): string | undefined {
  switch (tool) {
    case 'get_project':
      return summarizeProject(output)
    case 'list_tables':
      return summarizeList(output, 'tables')
    case 'run_query':
      return summarizeQuery(output)
    case 'get_dashboard':
      return summarizeDashboard(output)
    case 'get_draft':
      return summarizeDraft(output)
    case 'get_model':
      return summarizeModel(output)
    case 'list_metrics':
      return summarizeMetrics(output)
    case 'query_metric':
      return summarizeMetricQuery(output)
    case 'get_connector':
      return summarizeConnector(output)
    case 'get_stream':
      return summarizeStream(output)
    case 'connector_reference':
    case 'theme_reference':
    case 'read_guide':
      return summarizeReference(output)
    case 'sync_status':
      return summarizeSyncStatus(output)
    case 'sync_trace':
      return summarizeSyncTrace(output)
    case 'sync_history':
      return summarizeSyncHistory(output)
    case 'save_project_context':
      return summarizeProjectContext(output)
    default:
      return undefined
  }
}

function summarizeList(output: unknown, noun: string) {
  return Array.isArray(output) ? `${output.length} ${noun}` : undefined
}

function summarizeSyncStatus(output: unknown) {
  return Array.isArray(output) ? `sync status for ${output.length} sources` : undefined
}

function summarizeProject(output: unknown) {
  if (!isRecord(output)) return undefined
  const counts = [
    ['connectors', countOf(output.connectors)],
    ['sources', countOf(output.sources)],
    ['models', countOf(output.models)],
    ['metrics', countOf(output.metrics)],
    ['dashboards', countOf(output.dashboards)],
    ['folders', countOf(output.dashboardFolders)],
  ].filter((entry): entry is [string, number] => entry[1] !== undefined)
  if (counts.length === 0) return undefined
  return `project overview (${counts.map(([name, count]) => `${count} ${name}`).join(', ')})`
}

function summarizeQuery(output: unknown) {
  if (!isRecord(output)) return undefined
  const rows = countOf(output.rows)
  if (rows === undefined) return undefined
  const columns = Array.isArray(output.columns)
    ? output.columns.filter((column): column is string => typeof column === 'string')
    : []
  const shown = columns.slice(0, MAX_LISTED).join(', ')
  const suffix = columns.length > MAX_LISTED ? `, +${columns.length - MAX_LISTED} more` : ''
  const truncated = output.truncated === true ? ', truncated' : ''
  return columns.length > 0 ? `${rows} rows (${shown}${suffix}${truncated})` : `${rows} rows${truncated}`
}

function summarizeDashboard(output: unknown) {
  if (!isRecord(output)) return undefined
  const id = stringField(output, 'id')
  const blocks = countOf(output.blocks)
  if (!id || blocks === undefined) return undefined
  const title = stringField(output, 'title')
  const detail = title ? `"${title}", ${blocks} blocks` : `${blocks} blocks`
  return `dashboard "${id}" (${detail})`
}

function summarizeDraft(output: unknown) {
  if (!isRecord(output) || !isRecord(output.dashboard)) return undefined
  const id = stringField(output.dashboard, 'id')
  const blocks = countOf(output.dashboard.blocks)
  if (!id || blocks === undefined) return undefined
  const problems = countOf(output.problems) ?? 0
  return `draft of dashboard "${id}" (${blocks} blocks, ${problems} problems)`
}

function summarizeModel(output: unknown) {
  if (!isRecord(output)) return undefined
  const name = stringField(output, 'name')
  if (name) return `model "${name}"`
  const models = countOf(output.models)
  if (models !== undefined) return `${models} models`
  return undefined
}

function summarizeMetrics(output: unknown) {
  if (!isRecord(output)) return undefined
  if (isRecord(output.metric)) {
    const id = stringField(output.metric, 'id')
    if (id) return `metric "${id}"`
  }
  const metrics = countOf(output.metrics)
  if (metrics !== undefined) return `${metrics} metrics`
  return undefined
}

function summarizeMetricQuery(output: unknown) {
  if (!isRecord(output)) return undefined
  const rows = countOf(output.rows)
  const metricId = isRecord(output.metric) ? stringField(output.metric, 'id') : undefined
  if (metricId && rows !== undefined) return `metric "${metricId}" (${rows} rows)`
  if (metricId) return `metric "${metricId}"`
  return undefined
}

function summarizeConnector(output: unknown) {
  if (!isRecord(output)) return undefined
  const id = stringField(output, 'id')
  if (!id) return undefined
  const streams = countOf(output.streams)
  return streams !== undefined ? `connector "${id}" (${streams} streams)` : `connector "${id}"`
}

function summarizeStream(output: unknown) {
  if (!isRecord(output)) return undefined
  const name = stringField(output, 'name')
  return name ? `stream "${name}"` : undefined
}

function summarizeReference(output: unknown) {
  if (isRecord(output)) {
    const topic = stringField(output, 'topic')
    if (topic) return `reference for "${topic}"`
  }
  return 'reference documentation'
}

function summarizeSyncTrace(output: unknown) {
  if (!isRecord(output)) return undefined
  const streams = countOf(output.streams)
  const entries = countOf(output.entries)
  if (streams === undefined && entries === undefined) return undefined
  return `sync trace (${streams ?? 0} streams, ${entries ?? 0} entries)`
}

function summarizeSyncHistory(output: unknown) {
  if (Array.isArray(output)) return `${output.length} sync runs`
  if (!isRecord(output)) return undefined
  const id = stringField(output, 'id')
  const status = stringField(output, 'status')
  if (!id) return undefined
  return status ? `sync run "${id}" (${status})` : `sync run "${id}"`
}

function summarizeProjectContext(output: unknown) {
  if (!isRecord(output)) return undefined
  const status = stringField(output, 'status')
  const bytes = typeof output.bytes === 'number' ? output.bytes : undefined
  if (!status) return undefined
  return bytes !== undefined ? `project context (${status}, ${bytes} bytes)` : `project context (${status})`
}

function summarizeGeneric(output: unknown) {
  if (Array.isArray(output)) return `list of ${output.length} items`
  if (typeof output === 'string') return 'text output'
  if (!isRecord(output)) return 'value'
  const keys = Object.keys(output)
  const shown = keys.slice(0, MAX_LISTED).join(', ')
  const more = keys.length > MAX_LISTED ? `, +${keys.length - MAX_LISTED} more` : ''
  return keys.length > 0 ? `object with keys: ${shown}${more}` : 'empty object'
}
