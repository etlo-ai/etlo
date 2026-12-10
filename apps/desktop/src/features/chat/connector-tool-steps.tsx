import { use, type ReactNode } from 'react'
import { FlaskConicalIcon } from 'lucide-react'
import { ConnectorsIcon, KeyIcon } from '~/components/icons'
import { plural } from '~/lib/format'
import { SettingsRequest } from '~/features/chat/settings-request-step'
import {
  JsonDetail,
  SendContext,
  ToolLine,
  ToolStatusLine,
  type ToolPart,
  type ToolStepFlags,
} from '~/features/chat/tool-line'

export type ConnectorToolPart = Extract<
  ToolPart,
  { type: 'tool-save_connector' | 'tool-save_stream' | 'tool-remove_stream' | 'tool-test_connector' }
>

function specSaveEnding(
  output: { needsFormat: unknown } | { saved: false; errors: string[] } | { saved: true } | undefined,
  what: string,
  icon: ReactNode,
): { title: string } | { errors: ReactNode } | undefined {
  if (!output) return undefined
  if ('needsFormat' in output) return { title: `${what} waits for the connector format` }
  if (output.saved) return undefined
  const title = `${what} had ${plural(output.errors.length, 'error')}`
  return { errors: <SpecErrors icon={icon} title={title} errors={output.errors} /> }
}

function SpecErrors({ icon, title, errors }: { icon: ReactNode; title: string; errors: string[] }) {
  return (
    <ToolLine
      icon={icon}
      title={title}
      status="error"
      detail={
        <ul className="text-destructive-foreground flex flex-col gap-1">
          {errors.map((error) => (
            <li key={error}>{error}</li>
          ))}
        </ul>
      }
    />
  )
}

function ConnectorSettingsStep({ id, missing }: { id: string; missing: string[] }) {
  const send = use(SendContext)
  return (
    <SettingsRequest
      id={id}
      onSend={send}
      header={<ToolLine icon={<KeyIcon />} title={`${id} needs ${missing.join(', ')} to test`} />}
    />
  )
}

function saveConnectorTitle(
  id: string,
  spec: Record<string, unknown> | undefined,
  output: { saved: true; streams: { name: string }[] } | undefined,
) {
  const settingsOnly = spec !== undefined && !('streams' in spec)
  if (settingsOnly) {
    return output?.saved ? `Saved connector ${id} settings` : `Writing connector ${id} settings`
  }
  if (!output?.saved) return `Writing connector ${id}`
  return `Saved connector ${id} (${output.streams.map((s) => s.name).join(', ')})`
}

type SpecSaveOutput = { needsFormat: unknown } | { saved: false; errors: string[] } | { saved: true }

function isSavedOutput<T extends SpecSaveOutput>(
  output: T | undefined,
): output is Extract<T, { saved: true }> {
  return Boolean(output && 'saved' in output && output.saved)
}

function SpecSaveStep({
  part,
  flags,
  what,
  output,
  title,
  value,
}: {
  part: ToolPart
  flags: ToolStepFlags
  what: string
  output: SpecSaveOutput | undefined
  title: string
  value: unknown
}) {
  const icon = <ConnectorsIcon />
  const ending = specSaveEnding(output, what, icon)
  if (ending && 'errors' in ending) return ending.errors
  if (ending) return <ToolStatusLine icon={icon} title={ending.title} part={part} flags={flags} />
  const detail = value !== undefined && <JsonDetail value={value} />
  return <ToolStatusLine icon={icon} title={title} detail={detail} part={part} flags={flags} />
}

function SaveConnectorStep({
  part,
  flags,
}: {
  part: Extract<ConnectorToolPart, { type: 'tool-save_connector' }>
  flags: ToolStepFlags
}) {
  const output = flags.done ? part.output : undefined
  const spec = part.input?.spec
  const id = String(spec?.id ?? '…')
  const saved = isSavedOutput(output) ? output : undefined
  return (
    <SpecSaveStep
      part={part}
      flags={flags}
      what={`Connector ${id}`}
      output={output}
      title={saveConnectorTitle(id, spec, saved)}
      value={spec}
    />
  )
}

function SaveStreamStep({
  part,
  flags,
}: {
  part: Extract<ConnectorToolPart, { type: 'tool-save_stream' }>
  flags: ToolStepFlags
}) {
  const output = flags.done ? part.output : undefined
  const stream = part.input?.stream
  const streamName = stream?.name ?? '…'
  const connector = part.input?.connector ?? '…'
  const what = `Stream ${streamName} of ${connector}`
  const title = isSavedOutput(output)
    ? `Saved stream ${streamName} of ${connector}`
    : `Writing stream ${streamName} of ${connector}`
  return <SpecSaveStep part={part} flags={flags} what={what} output={output} title={title} value={stream} />
}

function RemoveStreamStep({
  part,
  flags,
}: {
  part: Extract<ConnectorToolPart, { type: 'tool-remove_stream' }>
  flags: ToolStepFlags
}) {
  const icon = <ConnectorsIcon />
  const output = flags.done ? part.output : undefined
  const stream = part.input?.stream ?? '…'
  const connector = part.input?.connector ?? '…'
  if (output && 'saved' in output) {
    const errors = plural(output.errors.length, 'error')
    return (
      <SpecErrors
        icon={icon}
        title={`Removing stream ${stream} from ${connector} had ${errors}`}
        errors={output.errors}
      />
    )
  }
  const title = output
    ? `Removed stream ${stream} from ${connector}`
    : `Removing stream ${stream} from ${connector}`
  return <ToolStatusLine icon={icon} title={title} part={part} flags={flags} />
}

function TestedConnectorStep({
  id,
  output,
}: {
  id: string
  output: Extract<
    NonNullable<Extract<ConnectorToolPart, { type: 'tool-test_connector' }>['output']>,
    { status: 'tested' }
  >
}) {
  const problems = output.streams.filter((s) => s.error || s.warnings.length > 0).length
  const title = `Tested ${id}: ${output.streams.length - problems}/${output.streams.length} streams clean, ${output.totalRequests} requests`
  const detail = (
    <ul className="flex flex-col gap-2">
      {output.streams.map((s) => (
        <li key={s.stream} className="flex flex-col gap-0.5">
          <span>
            <span className="font-mono">{s.stream}</span>: {s.records} records in {plural(s.pages, 'page')}
          </span>
          {s.error && <span className="text-destructive-foreground">{s.error}</span>}
          {s.warnings.map((w) => (
            <span key={w}>{w}</span>
          ))}
        </li>
      ))}
    </ul>
  )
  return (
    <ToolLine
      icon={<FlaskConicalIcon />}
      title={title}
      detail={detail}
      status={output.ok && problems === 0 ? undefined : 'error'}
    />
  )
}

function runningTestStep(
  id: string,
  output: Extract<ConnectorToolPart, { type: 'tool-test_connector' }>['output'] | undefined,
) {
  if (output?.status !== 'running') return { title: `Testing ${id}`, detail: null }
  const latest = output.progress.at(-1)
  const title = latest ? `Testing ${id}: ${latest}` : `Testing ${id}`
  const detail = (
    <ul className="text-muted-foreground flex flex-col gap-0.5">
      {output.progress.map((line, index) => (
        <li key={index}>{line}</li>
      ))}
    </ul>
  )
  return { title, detail }
}

function TestConnectorStep({
  part,
  flags,
}: {
  part: Extract<ConnectorToolPart, { type: 'tool-test_connector' }>
  flags: ToolStepFlags
}) {
  const id = part.input?.id ?? '…'
  const output = part.state === 'output-available' ? part.output : undefined
  if (output?.status === 'needs_settings') {
    return <ConnectorSettingsStep id={id} missing={output.missing.map((m) => m.label)} />
  }
  if (output?.status === 'tested') return <TestedConnectorStep id={id} output={output} />
  const { title, detail } = runningTestStep(id, output)
  return (
    <ToolStatusLine icon={<FlaskConicalIcon />} title={title} detail={detail} part={part} flags={flags} />
  )
}

export function ConnectorToolStep({ part, flags }: { part: ConnectorToolPart; flags: ToolStepFlags }) {
  switch (part.type) {
    case 'tool-save_connector':
      return <SaveConnectorStep part={part} flags={flags} />
    case 'tool-save_stream':
      return <SaveStreamStep part={part} flags={flags} />
    case 'tool-remove_stream':
      return <RemoveStreamStep part={part} flags={flags} />
    case 'tool-test_connector':
      return <TestConnectorStep part={part} flags={flags} />
  }
}
