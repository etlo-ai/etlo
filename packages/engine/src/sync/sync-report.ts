import { redact } from '@etlo/connector-sdk'
import type { StreamStats } from '../shared/types.ts'
import type { FinishedRun } from './sync-service.ts'
import type { SyncTrace, TraceEntry } from './trace.ts'

export interface SyncReportInput {
  connector: { id: string; version: string }
  appVersion: string
  run: FinishedRun
  trace: SyncTrace | null
  secrets: Record<string, string>
}

const REPORT_REQUESTS = 20

type RequestEntry = Extract<TraceEntry, { type: 'request' }>

export function syncReport(input: SyncReportInput) {
  const sections = [
    headerSection(input),
    errorSection(input.run),
    streamsSection(input.run),
    notesSection(input.run),
    requestsSection(input.trace),
  ]
  const text = sections.map((lines) => lines.join('\n') + '\n').join('\n')
  return redact(text, input.secrets)
}

function headerSection({ connector, appVersion, run }: SyncReportInput) {
  const finished = run.finishedAt ? `, finished ${run.finishedAt}` : ''
  return [
    'Sync report',
    `Connector: ${connector.id} ${connector.version}`,
    `App: ${appVersion}`,
    `Sync: ${run.status}, started ${run.startedAt}${finished}`,
  ]
}

function errorSection(run: FinishedRun) {
  return ['Error', run.error ?? 'none']
}

function streamsSection(run: FinishedRun) {
  const streams = run.streams ?? []
  if (streams.length === 0) return ['Streams', 'none recorded']
  return ['Streams', ...streams.map(streamLine)]
}

function streamLine(stream: StreamStats) {
  if (stream.error) return `- ${stream.stream} ${stream.status}: ${stream.error}`
  return `- ${stream.stream} ${stream.status}, ${stream.records.toLocaleString()} records`
}

function notesSection(run: FinishedRun) {
  const notes = run.notes ?? []
  if (notes.length === 0) return ['Notes', 'none']
  return ['Notes', ...notes.map((note) => `- ${note}`)]
}

function requestsSection(trace: SyncTrace | null) {
  const requests = (trace?.entries ?? []).filter((entry): entry is RequestEntry => entry.type === 'request')
  if (requests.length === 0) return ['Last requests', 'none recorded']
  const latest = requests.slice(-REPORT_REQUESTS)
  const earlier = requests.length - latest.length
  const heading = earlier > 0 ? `Last requests (${earlier} earlier left out)` : 'Last requests'
  return [heading, ...latest.map(requestLine)]
}

export function requestLine(entry: RequestEntry) {
  const at = `+${(entry.atMs / 1000).toFixed(1)}s`
  const answer = entry.status === null ? `no response (${entry.error ?? 'unknown'})` : String(entry.status)
  const place = [entry.stream, entry.partition].filter((part) => part !== null).join(' · ')
  const where = place ? ` [${place}]` : ''
  return `${at} ${entry.method} ${entry.url} ${answer} ${Math.round(entry.ms)} ms${where}`
}
