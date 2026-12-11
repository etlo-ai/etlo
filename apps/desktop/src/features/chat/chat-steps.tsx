import { Component, Suspense, lazy, type ReactNode } from 'react'
import { isReasoningUIPart, isTextUIPart } from 'ai'
import { BookOpenIcon, BrainIcon, GlobeIcon, RefreshCwIcon, SquareIcon } from 'lucide-react'
import {
  ConnectorsIcon,
  DashboardIcon,
  DataIcon,
  DocumentIcon,
  StyleIcon,
  TableIcon,
  WorkspaceIcon,
} from '~/components/icons'
import { Spinner } from '~/components/ui/spinner'
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '~/components/ui/trace'
import { AddedSourceCard } from '~/features/chat/added-source-card'
import { ConnectorToolStep } from '~/features/chat/connector-tool-steps'
import { DashboardCard } from '~/features/chat/dashboard-card'
import { RewriteBenchmarkCard } from '~/features/chat/rewrite-benchmark-card'
import { siteStepTitle } from '~/features/chat/site-step-title'
import {
  SendContext,
  SqlBlock,
  ToolLine,
  ToolStatusLine,
  type ToolPart,
  type ToolStepFlags,
} from '~/features/chat/tool-line'
import {
  draftEditTitle,
  firstLine,
  folderStepTitle,
  lineageTitle,
  metricStepTitle,
  parseReasoning,
  projectContextStepTitle,
  readUrlTitle,
  saveModelStepMeta,
  saveModelStepTitle,
  sourceStreamsTitle,
  stopSyncTitle,
  syncSourceTitle,
  tableCursorTitle,
  type DraftEditPart,
} from '~/features/chat/tool-step-text'
import { POST_TEXT_WAIT_MS, stepWait } from '~/features/chat/turn-progress'
import { useDelayedFlag } from '~/hooks/use-delayed-flag'
import type { AgentUIMessage } from '~/lib/engine'
import { plural } from '~/lib/format'

export { SendContext }

const ThemeCard = lazy(() => import('~/features/chat/theme-card').then((m) => ({ default: m.ThemeCard })))
const Markdown = lazy(() => import('~/components/markdown').then((m) => ({ default: m.Markdown })))

type Part = AgentUIMessage['parts'][number]
type UnavailableToolPart = Extract<Part, { type: 'dynamic-tool' }>

export class StepErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  override state = { error: null as Error | null }
  static getDerivedStateFromError(error: Error) {
    return { error }
  }
  override render() {
    if (this.state.error) {
      return (
        <p className="text-destructive-foreground text-xs">
          Couldn't display this message: {this.state.error.message}
        </p>
      )
    }
    return this.props.children
  }
}

export function AssistantParts({
  parts,
  streaming,
  onOpenDashboard,
}: {
  parts: Part[]
  streaming: boolean
  onOpenDashboard: (id: string) => void
}) {
  const wait = stepWait(parts, streaming)
  const waitedAfterText = useDelayedFlag(wait === 'after-text', POST_TEXT_WAIT_MS)
  const blocks: ReactNode[] = []
  let steps: ReactNode[] = []
  const flush = () => {
    if (steps.length > 0) blocks.push(<Trace key={`trace-${blocks.length}`}>{steps}</Trace>)
    steps = []
  }

  parts.forEach((part, index) => {
    if (isTextUIPart(part)) {
      if (!part.text.trim()) return
      flush()
      blocks.push(
        <Suspense key={index} fallback={part.text}>
          <Markdown streaming={streaming && index === parts.length - 1}>{part.text}</Markdown>
        </Suspense>,
      )
    } else if (isReasoningUIPart(part)) {
      if (part.text.trim()) {
        // AI SDK: a stopped turn leaves its last reasoning part in state 'streaming'.
        steps.push(
          <ReasoningStep
            key={index}
            text={part.text.trim()}
            running={streaming && part.state === 'streaming'}
          />,
        )
      }
    } else if (part.type.startsWith('tool-')) {
      steps.push(
        <ToolStep
          key={index}
          part={part as ToolPart}
          streaming={streaming}
          onOpenDashboard={onOpenDashboard}
        />,
      )
    } else if (part.type === 'dynamic-tool') {
      steps.push(<UnavailableToolStep key={index} part={part} streaming={streaming} />)
    }
  })
  if (wait === 'now' || waitedAfterText) steps.push(<ThinkingLine key="thinking" />)
  flush()
  return <>{blocks}</>
}

function ThinkingLine() {
  return (
    <TraceLine status="running">
      <TraceIcon>
        <Spinner className="size-3.5" />
      </TraceIcon>
      <TraceTitle>Thinking</TraceTitle>
    </TraceLine>
  )
}

export function PendingTrace() {
  return (
    <Trace>
      <ThinkingLine />
    </Trace>
  )
}

function ReasoningStep({ text, running }: { text: string; running: boolean }) {
  const { short, title, heading, body } = parseReasoning(text, running)
  return (
    <TraceCollapsible disabled={short}>
      <TraceCollapsibleTrigger>
        <TraceLine status={running ? 'running' : undefined} className={short ? 'items-start' : undefined}>
          <TraceIcon className={short ? 'h-[1.625em]' : undefined}>
            <BrainIcon />
          </TraceIcon>
          <TraceTitle className={short ? 'whitespace-normal' : undefined}>{title}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      {!short && (
        <TraceCollapsibleContent>
          <TraceDescription className="flex flex-col gap-1 whitespace-pre-wrap">
            {heading && <span className="text-foreground font-medium">{heading}</span>}
            {body}
          </TraceDescription>
        </TraceCollapsibleContent>
      )}
    </TraceCollapsible>
  )
}

interface StepView {
  icon: ReactNode
  title: string
  detail?: ReactNode
}

function finishedOutput<P extends ToolPart>(
  part: P,
): Extract<P, { state: 'output-available' }>['output'] | undefined {
  return part.state === 'output-available' && !part.preliminary
    ? (part.output as Extract<P, { state: 'output-available' }>['output'])
    : undefined
}

function queryStepView(part: Extract<ToolPart, { type: 'tool-run_query' }>): StepView {
  const sql = part.input?.sql
  const output = finishedOutput(part)
  return {
    icon: <DataIcon />,
    title: sql ? `Queried ${firstLine(sql)}` : 'Writing query',
    detail: sql && (
      <div className="flex flex-col gap-2">
        <SqlBlock sql={sql} complete={part.state !== 'input-streaming'} />
        {output && (
          <span className="text-muted-foreground">
            {plural(output.rows.length, 'row')}
            {output.truncated ? ' (truncated)' : ''}
          </span>
        )}
      </div>
    ),
  }
}

function saveModelsStepView(part: Extract<ToolPart, { type: 'tool-save_models' }>): StepView {
  const names = (part.input?.models ?? [])
    .map((entry) => entry?.name)
    .filter((name): name is string => Boolean(name))
  const label = names.length === 0 ? 'models' : names.join(', ')
  const output = finishedOutput(part)
  const title = output ? `Saved ${label}` : `Saving ${label}`
  return { icon: <DocumentIcon />, title }
}

function saveModelStepView(part: Extract<ToolPart, { type: 'tool-save_model' }>): StepView {
  const output = finishedOutput(part)
  const title = saveModelStepTitle(part.input?.name, output)
  const meta = saveModelStepMeta(output)
  const sql = part.input?.sql
  const detail =
    sql || meta ? (
      <div className="flex flex-col gap-2">
        {meta && <span className="text-muted-foreground text-2xs tabular-nums">{meta}</span>}
        {sql && <SqlBlock sql={sql} complete={part.state !== 'input-streaming'} />}
      </div>
    ) : undefined
  return { icon: <DocumentIcon />, title, detail }
}

function draftStepView(part: DraftEditPart, running: boolean): StepView {
  const output = finishedOutput(part)
  const detail =
    output && !output.applied ? (
      <p className="text-muted-foreground whitespace-pre-wrap">
        {output.errors.map((error) => error.error).join('\n')}
      </p>
    ) : undefined
  return { icon: <DashboardIcon />, title: draftEditTitle(part, running), detail }
}

function readWorkspaceView(
  part: Extract<
    ToolPart,
    {
      type:
        | 'tool-list_tables'
        | 'tool-get_project'
        | 'tool-get_dashboard'
        | 'tool-get_model'
        | 'tool-get_lineage'
        | 'tool-theme_reference'
        | 'tool-get_draft'
    }
  >,
  running: boolean,
): StepView {
  const readVerb = running ? 'Reading' : 'Read'
  switch (part.type) {
    case 'tool-list_tables': {
      const output = finishedOutput(part)
      return {
        icon: <TableIcon />,
        title: running ? 'Looking at tables' : `Looked at ${output ? output.length : ''} tables`,
      }
    }
    case 'tool-get_project':
      return { icon: <DocumentIcon />, title: running ? 'Reading project' : 'Read the project overview' }
    case 'tool-get_dashboard':
      return { icon: <DashboardIcon />, title: `${readVerb} dashboard ${part.input?.id ?? '…'}` }
    case 'tool-get_model':
      return { icon: <DocumentIcon />, title: `${readVerb} models.${part.input?.name ?? '…'}` }
    case 'tool-get_lineage':
      return { icon: <TableIcon />, title: lineageTitle(part.input, running) }
    case 'tool-theme_reference':
      return { icon: <BookOpenIcon />, title: `${readVerb} the theme reference` }
    case 'tool-get_draft':
      return { icon: <DashboardIcon />, title: `${readVerb} the draft` }
  }
}

function metricOrContextView(
  part: Extract<
    ToolPart,
    {
      type:
        | 'tool-list_metrics'
        | 'tool-save_metric'
        | 'tool-delete_metric'
        | 'tool-query_metric'
        | 'tool-save_project_context'
        | 'tool-read_url'
        | 'tool-read_guide'
    }
  >,
  running: boolean,
): StepView {
  switch (part.type) {
    case 'tool-list_metrics':
    case 'tool-save_metric':
    case 'tool-delete_metric':
    case 'tool-query_metric':
      return {
        icon: part.type === 'tool-query_metric' ? <DataIcon /> : <DocumentIcon />,
        title: metricStepTitle(part.type, part.input, running),
      }
    case 'tool-save_project_context': {
      const output = finishedOutput(part)
      return { icon: <DocumentIcon />, title: projectContextStepTitle(output !== undefined, output?.status) }
    }
    case 'tool-read_url': {
      const output = finishedOutput(part)
      return {
        icon: <BookOpenIcon />,
        title: readUrlTitle(part.input?.url, running, Boolean(output?.truncated)),
      }
    }
    case 'tool-read_guide':
      return {
        icon: <BookOpenIcon />,
        title: `${running ? 'Reading' : 'Read'} the ${part.input?.topic ?? '…'} guide`,
      }
  }
}

function searchCommunityTitle(part: Extract<ToolPart, { type: 'tool-search_community' }>) {
  const words = part.input?.query ?? part.input?.category ?? ''
  const output = finishedOutput(part)
  if (!output) return `Searching the community for “${words}”`
  return `Searched the community for “${words}”: ${plural(output.total, 'connector')} found`
}

function streamRefLabel(input: { stream?: string; connector?: string } | undefined) {
  return `stream ${input?.stream ?? '…'} of ${input?.connector ?? '…'}`
}

function connectorReferenceTitle(topic: string | undefined, running: boolean) {
  return `${running ? 'Reading' : 'Read'} the connector format${topic ? `: ${topic}` : ''}`
}

function connectorReadView(
  part: Extract<
    ToolPart,
    {
      type:
        | 'tool-get_connector'
        | 'tool-get_stream'
        | 'tool-search_community'
        | 'tool-connector_reference'
        | 'tool-delete_connector'
    }
  >,
  done: boolean,
  running: boolean,
): StepView {
  switch (part.type) {
    case 'tool-get_connector':
      return { icon: <ConnectorsIcon />, title: `Looked at connector ${part.input?.id ?? '…'}` }
    case 'tool-get_stream':
      return { icon: <ConnectorsIcon />, title: `Looked at ${streamRefLabel(part.input)}` }
    case 'tool-search_community':
      return { icon: <ConnectorsIcon />, title: searchCommunityTitle(part) }
    case 'tool-connector_reference':
      return { icon: <BookOpenIcon />, title: connectorReferenceTitle(part.input?.topic, running) }
    case 'tool-delete_connector':
      return {
        icon: <ConnectorsIcon />,
        title: `${done ? 'Deleted' : 'Deleting'} connector ${part.input?.id ?? '…'}`,
      }
  }
}

function sourceSettingsView(
  part: Extract<
    ToolPart,
    {
      type:
        | 'tool-add_source'
        | 'tool-set_source_streams'
        | 'tool-set_table_cursor'
        | 'tool-list_source_tables'
        | 'tool-propose_theme'
    }
  >,
  done: boolean,
  running: boolean,
): StepView {
  switch (part.type) {
    case 'tool-add_source':
      return { icon: <DataIcon />, title: `Adding source ${part.input?.name ?? ''}` }
    case 'tool-set_source_streams':
      return { icon: <DataIcon />, title: sourceStreamsTitle(part.input, done) }
    case 'tool-set_table_cursor':
      return { icon: <DataIcon />, title: tableCursorTitle(part.input, done) }
    case 'tool-list_source_tables':
      return {
        icon: <DataIcon />,
        title: `${running ? 'Listing' : 'Listed'} the tables of ${part.input?.sourceId ?? ''}`,
      }
    case 'tool-propose_theme': {
      const name = part.input?.theme?.name
      return { icon: <StyleIcon />, title: `Proposing ${name ? `the theme "${String(name)}"` : 'a theme'}` }
    }
  }
}

function syncStepView(
  part: Extract<ToolPart, { type: 'tool-sync_source' | 'tool-sync_status' | 'tool-stop_sync' }>,
  running: boolean,
): StepView {
  switch (part.type) {
    case 'tool-sync_source': {
      const output = finishedOutput(part)
      return {
        icon: <RefreshCwIcon />,
        title: syncSourceTitle(part.input?.sourceId, output !== undefined, output?.started),
      }
    }
    case 'tool-sync_status': {
      const source = part.input?.sourceId
      return {
        icon: <RefreshCwIcon />,
        title: `${running ? 'Checking' : 'Checked'} sync status${source ? ` of ${source}` : ''}`,
      }
    }
    case 'tool-stop_sync': {
      const output = finishedOutput(part)
      return {
        icon: <SquareIcon />,
        title: stopSyncTitle(part.input?.sourceId, output !== undefined, output?.stopped),
      }
    }
  }
}

function stepViewOf(
  part: Exclude<
    ToolPart,
    {
      type:
        | 'tool-save_dashboard'
        | 'tool-verify_query_rewrite'
        | 'tool-save_connector'
        | 'tool-save_stream'
        | 'tool-remove_stream'
        | 'tool-test_connector'
    }
  >,
  done: boolean,
  running: boolean,
): StepView {
  switch (part.type) {
    case 'tool-run_query':
      return queryStepView(part)
    case 'tool-save_model':
      return saveModelStepView(part)
    case 'tool-save_models':
      return saveModelsStepView(part)
    case 'tool-list_tables':
    case 'tool-get_project':
    case 'tool-get_dashboard':
    case 'tool-get_model':
    case 'tool-get_lineage':
    case 'tool-theme_reference':
    case 'tool-get_draft':
      return readWorkspaceView(part, running)
    case 'tool-list_metrics':
    case 'tool-save_metric':
    case 'tool-delete_metric':
    case 'tool-query_metric':
    case 'tool-save_project_context':
    case 'tool-read_url':
    case 'tool-read_guide':
      return metricOrContextView(part, running)
    case 'tool-get_connector':
    case 'tool-get_stream':
    case 'tool-search_community':
    case 'tool-connector_reference':
    case 'tool-delete_connector':
      return connectorReadView(part, done, running)
    case 'tool-add_source':
    case 'tool-set_source_streams':
    case 'tool-set_table_cursor':
    case 'tool-list_source_tables':
    case 'tool-propose_theme':
      return sourceSettingsView(part, done, running)
    case 'tool-sync_source':
    case 'tool-sync_status':
    case 'tool-stop_sync':
      return syncStepView(part, running)
    case 'tool-add_block':
    case 'tool-update_block':
    case 'tool-move_block':
    case 'tool-remove_block':
    case 'tool-set_dashboard':
    case 'tool-set_filter':
    case 'tool-remove_filter':
      return draftStepView(part, running)
    case 'tool-open_site':
    case 'tool-wait_for_sign_in':
    case 'tool-go_to_page':
    case 'tool-click_on_page':
    case 'tool-scroll_page':
    case 'tool-list_requests':
    case 'tool-read_response':
    case 'tool-read_page':
      return { icon: <GlobeIcon />, title: siteStepTitle(part, running) }
    case 'tool-save_dashboard_folder':
    case 'tool-move_dashboard_to_folder':
    case 'tool-delete_dashboard_folder':
      return { icon: <WorkspaceIcon />, title: folderStepTitle(part, done) }
    case 'tool-delete_dashboard':
    case 'tool-delete_model':
    case 'tool-delete_source':
    case 'tool-sync_history':
    case 'tool-sync_trace':
      return { icon: <TableIcon />, title: part.type.replace(/^tool-/, '') }
  }
}

function stepFlagsOf(part: ToolPart, streaming: boolean): ToolStepFlags {
  // AI SDK: a preliminary output is a progress update from a tool still running.
  const done = part.state === 'output-available' && !part.preliminary
  const failed = part.state === 'output-error'
  const running = !done && !failed
  return { done, failed, running, stopped: running && !streaming }
}

const CONNECTOR_TOOL_TYPES = new Set([
  'tool-save_connector',
  'tool-save_stream',
  'tool-remove_stream',
  'tool-test_connector',
])

function isConnectorToolPart(
  part: ToolPart,
): part is Extract<
  ToolPart,
  { type: 'tool-save_connector' | 'tool-save_stream' | 'tool-remove_stream' | 'tool-test_connector' }
> {
  return CONNECTOR_TOOL_TYPES.has(part.type)
}

function toolCardFor(
  part: ToolPart,
  streaming: boolean,
  onOpenDashboard: (id: string) => void,
): ReactNode | undefined {
  if (part.type === 'tool-save_dashboard') {
    return <DashboardCard part={part} streaming={streaming} onOpenDashboard={onOpenDashboard} />
  }
  if (part.type === 'tool-verify_query_rewrite') {
    return <RewriteBenchmarkCard part={part} streaming={streaming} />
  }
  if (part.type === 'tool-add_source' && part.state === 'output-available') {
    return <AddedSourceCard connector={part.input.connector} output={part.output} streaming={streaming} />
  }
  if (part.type === 'tool-propose_theme') {
    const output = finishedOutput(part)
    if (output) {
      return (
        <Suspense>
          <ThemeCard card={part.toolCallId} output={output} streaming={streaming} />
        </Suspense>
      )
    }
  }
  return undefined
}

function ToolStep({
  part,
  streaming,
  onOpenDashboard,
}: {
  part: ToolPart
  streaming: boolean
  onOpenDashboard: (id: string) => void
}) {
  const flags = stepFlagsOf(part, streaming)
  const card = toolCardFor(part, streaming, onOpenDashboard)
  if (card !== undefined) return card
  if (part.type === 'tool-save_dashboard' || part.type === 'tool-verify_query_rewrite') return null
  if (isConnectorToolPart(part)) return <ConnectorToolStep part={part} flags={flags} />
  const view = stepViewOf(part, flags.done, flags.running)
  return <ToolStatusLine icon={view.icon} title={view.title} detail={view.detail} part={part} flags={flags} />
}

function UnavailableToolStep({ part, streaming }: { part: UnavailableToolPart; streaming: boolean }) {
  const done = part.state === 'output-available' && !part.preliminary
  const failed = part.state === 'output-error'
  const running = !done && !failed
  const detail = failed && <p className="text-destructive-foreground whitespace-pre-wrap">{part.errorText}</p>
  if (running && !streaming) {
    return <ToolLine icon={<TableIcon />} title={`${part.toolName} (stopped)`} status="pending" />
  }
  return (
    <ToolLine
      icon={<TableIcon />}
      title={part.toolName}
      detail={detail}
      status={running ? 'running' : failed ? 'error' : undefined}
    />
  )
}
