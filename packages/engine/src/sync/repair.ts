import { redact, type ConnectorSpec, type StreamScripts } from '@etlo/connector-sdk'
import type { SourceDef } from '../shared/types.ts'
import type { SourceStream } from './stream-health.ts'
import { requestLine } from './sync-report.ts'
import type { FinishedRun } from './sync-service.ts'
import type { SyncTrace, TraceEntry } from './trace.ts'

type FixableStream = Pick<SourceStream, 'stream' | 'failure'> & { error: string }

type StreamScriptText =
  | { kind: 'none' }
  | { kind: 'written'; file: string; text: string }
  | { kind: 'missing'; file: string }

export interface RepairInput {
  source: Pick<SourceDef, 'id' | 'name' | 'connector'>
  run: FinishedRun
  stream: FixableStream
  trace: SyncTrace | null
  script: StreamScriptText
  secrets: Record<string, string>
}

export function scriptTextOf(spec: ConnectorSpec | null, scripts: StreamScripts, stream: string) {
  const file = spec?.streams.find((candidate) => candidate.name === stream)?.script
  if (file === undefined) return { kind: 'none' } satisfies StreamScriptText
  const text = scripts[file]
  if (text === undefined) return { kind: 'missing', file } satisfies StreamScriptText
  return { kind: 'written', file, text } satisfies StreamScriptText
}

const QUOTED_VISITS = 15

type Visit = Extract<TraceEntry, { type: 'request' | 'page' }>

export function repairMessage(input: RepairInput) {
  const message = input.stream.failure === 'repair' ? siteRepairMessage(input) : streamFailureMessage(input)
  return redact(message, input.secrets)
}

function siteRepairMessage({ source, run, stream, trace }: RepairInput) {
  const lines = [
    `Fix with agent: the source ${source.name} (${source.id}) needs repair. Its sync ${run.id}, started ` +
      `${run.startedAt}, failed in stream ${stream.stream}:`,
    '',
    stream.error,
    '',
    ...visitsSection(visitsOf(trace)),
    '',
    'Find what changed on the site, and repair the stream.',
  ]
  return lines.join('\n')
}

function streamFailureMessage({ source, run, stream, trace, script }: RepairInput) {
  const visits = visitsOf(trace).filter((entry) => entry.stream === stream.stream)
  const lines = [
    `Fix with agent: the stream ${stream.stream} of the source ${source.name} (${source.id}) failed in its ` +
      `sync ${run.id}, started ${run.startedAt}:`,
    '',
    stream.error,
    '',
    ...visitsSection(visits),
    '',
    ...scriptSection(script),
    script.kind === 'none'
      ? specInstruction(source.connector)
      : scriptInstruction(source.connector, script.file),
  ]
  return lines.join('\n')
}

function scriptSection(script: StreamScriptText) {
  if (script.kind === 'none') return []
  if (script.kind === 'missing') {
    return [`The stream runs the script ${script.file}, which isn't beside the connector's spec.`, '']
  }
  return [
    `The stream runs the script ${script.file}, beside the connector's spec:`,
    '',
    '```js',
    script.text.trimEnd(),
    '```',
    '',
  ]
}

const LEAVE_UNFIXABLE =
  "If it is something the connector can't fix (a sign-in or a key refused, the API down, a rate limit), " +
  'explain what happened and what to do about it, and change nothing.'

function specInstruction(connector: string) {
  return (
    `Work out whether the connector's spec (${connector}) causes this: a wrong path, field or pagination. ` +
    'If it does, read the stream with get_stream, fix that stream alone with save_stream, test it with ' +
    `test_connector, and say what you changed. ${LEAVE_UNFIXABLE}`
  )
}

function scriptInstruction(connector: string, file: string) {
  return (
    `Work out whether the connector's spec (${connector}) or the script ${file} causes this: a wrong field, ` +
    'or a request, an order or a stop the script gets wrong. If it does, read the stream with get_stream, fix ' +
    'that stream alone with save_stream, giving the whole script when you change it, test it with ' +
    `test_connector, and say what you changed. ${LEAVE_UNFIXABLE}`
  )
}

function visitsOf(trace: SyncTrace | null) {
  return (trace?.entries ?? []).filter(
    (entry): entry is Visit => entry.type === 'request' || entry.type === 'page',
  )
}

function visitsSection(visits: Visit[]) {
  const quoted = visits.slice(-QUOTED_VISITS)
  const earlier = visits.length - quoted.length
  const heading =
    earlier > 0 ? `Its last pages and requests (${earlier} earlier left out):` : 'Its pages and requests:'
  return [heading, ...(quoted.length > 0 ? quoted.map(visitLine) : ['none recorded'])]
}

function visitLine(entry: Visit) {
  if (entry.type === 'request') return requestLine(entry)
  const at = `+${(entry.atMs / 1000).toFixed(1)}s`
  const answer = entry.status === null ? `not loaded (${entry.error ?? 'unknown'})` : String(entry.status)
  return `${at} page ${entry.url} ${answer} ${Math.round(entry.ms)} ms`
}
