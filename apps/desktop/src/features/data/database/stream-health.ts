import type { ConnectorSummary, SourceOverview } from '~/lib/engine'
import { timeAgo } from '~/lib/format'

export type SourceStream = SourceOverview['streamHealth'][number]
type Table = SourceOverview['tables'][number]
type StreamSummary = Pick<NonNullable<ConnectorSummary['streams']>[number], 'name' | 'script' | 'problems'>

export interface StreamScript {
  file: string
  note: string
  broken: boolean
}

export type FailingStream = SourceStream & { health: 'behind' | 'needs_you' }

export const HEALTH_MARK: Partial<Record<SourceStream['health'], string>> = {
  behind: "Didn't sync",
  needs_you: 'Needs you',
  off: 'Turned off',
}

const HEALTH_WORDS: Record<FailingStream['health'], string> = {
  behind: "didn't sync",
  needs_you: 'needs you',
}

export const isFailing = (stream: SourceStream): stream is FailingStream =>
  stream.health === 'behind' || stream.health === 'needs_you'

export function failingStreams(source: Pick<SourceOverview, 'streamHealth'>) {
  return source.streamHealth.filter(isFailing)
}

export function tableHealth(source: Pick<SourceOverview, 'streamHealth'>, table: Pick<Table, 'stream'>) {
  return source.streamHealth.find((stream) => stream.stream === table.stream)
}

export function tableCount(source: Pick<SourceOverview, 'tables'>, streams: Pick<SourceStream, 'stream'>[]) {
  let count = 0
  for (const { stream } of streams) {
    count += Math.max(1, source.tables.filter((table) => table.stream === stream).length)
  }
  return count
}

export function failingWithoutTable(source: Pick<SourceOverview, 'streamHealth' | 'tables'>) {
  const owners = new Set(source.tables.map((table) => table.stream))
  return failingStreams(source).filter((stream) => !owners.has(stream.stream))
}

export function healthLine(stream: FailingStream) {
  const line = `${stream.stream} ${HEALTH_WORDS[stream.health]}`
  return stream.error ? `${line}: ${stream.error}` : line
}

export function healthNote(stream: FailingStream) {
  if (stream.health === 'behind') {
    return `The last sync didn't update this table: ${healthLine(stream)}. It keeps what earlier syncs stored.`
  }
  return (
    `This table needs you: ${healthLine(stream)}. Scheduled syncs leave it out until it is fixed; a sync by ` +
    'hand still tries it.'
  )
}

export function updatedLine(table: Pick<Table, 'updatedAt'>, now = Date.now()) {
  return table.updatedAt === null ? null : `updated ${timeAgo(table.updatedAt, now, 'narrow')}`
}

export function staleLine(
  table: Pick<Table, 'updatedAt'>,
  lastRunStartedAt: string | undefined,
  now = Date.now(),
) {
  if (table.updatedAt === null) return null
  const refreshed =
    lastRunStartedAt !== undefined && Date.parse(table.updatedAt) >= Date.parse(lastRunStartedAt)
  return refreshed ? null : updatedLine(table, now)
}

export function streamScript(streams: StreamSummary[] | null, stream: string | null): StreamScript | null {
  const summary = streams?.find((candidate) => candidate.name === stream)
  if (!summary?.script) return null
  const broken = summary.problems.length > 0
  const note = broken
    ? summary.problems.join('; ')
    : `Its requests are sent by the script ${summary.script}, beside connector.json`
  return { file: summary.script, note, broken }
}
