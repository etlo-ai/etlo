import { Fragment, type ReactNode } from 'react'
import { CirclePauseIcon } from 'lucide-react'
import { ErrorIcon, InfoIcon, WarningIcon } from '~/components/icons'
import { FixWithAgentButton, FixWithAgentMenu } from '~/components/fix-with-agent-button'
import { PanelNotice } from '~/components/panel-notice'
import { Badge } from '~/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  failingStreams,
  healthLine,
  tableCount,
  type FailingStream,
} from '~/features/data/database/stream-health'
import { listsWarnings, needYouLine, type SourceState } from '~/features/data/sources/source-state'
import { useFixWithAgent } from '~/hooks/use-fix-with-agent'
import type { SourceOverview } from '~/lib/engine'
import { plural } from '~/lib/format'

type SourceChangeNotes = NonNullable<NonNullable<SourceOverview['lastRun']>['changeNotes']>

export function hasSourceNotes(source: SourceOverview, state: SourceState | undefined): boolean {
  if (source.lastRun?.changeNotes) return true
  if (!state) return false
  const warned = listsWarnings(state) && (source.lastRun?.warnings ?? []).length > 0
  return warned || ['failed', 'partial', 'needs_you', 'stalled', 'paused'].includes(state.kind)
}

export function SourceNotes({
  source,
  state,
  report,
}: {
  source: SourceOverview
  state: SourceState | undefined
  report: ReactNode
}) {
  const warnings = state && listsWarnings(state) ? (source.lastRun?.warnings ?? []) : []
  return (
    <>
      {state?.kind === 'failed' && <FailedNote source={source} report={report} />}
      {(state?.kind === 'partial' || state?.kind === 'needs_you') && (
        <FailingNote source={source} report={report} />
      )}
      {warnings.length > 0 && <WarningsNote warnings={warnings} />}
      {(state?.kind === 'stalled' || state?.kind === 'paused') && (
        <PausedNote stalled={state.kind === 'stalled'} note={source.lastRun?.note} />
      )}
      {source.lastRun?.changeNotes && (
        <ChangeNotes connectorName={source.connectorName} changes={source.lastRun.changeNotes} />
      )}
    </>
  )
}

function FailedNote({ source, report }: { source: SourceOverview; report: ReactNode }) {
  if (failingStreams(source).length > 0) {
    return <FailingNote source={source} failed report={report} />
  }
  return (
    <PanelNotice tone="error" icon={<ErrorIcon />} action={report || undefined}>
      <p className="line-clamp-3">{source.lastRun?.error}</p>
    </PanelNotice>
  )
}

function FailingStreamName({ stream }: { stream: FailingStream }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Badge variant="outline" mono tabIndex={0}>
            {stream.stream}
          </Badge>
        }
      />
      <TooltipContent className="max-w-sm break-words">{healthLine(stream)}</TooltipContent>
    </Tooltip>
  )
}

function FixStreams({ sourceId, streams }: { sourceId: string; streams: string[] }) {
  const fix = useFixWithAgent()
  const [only] = streams
  if (only === undefined) return null
  if (streams.length === 1) {
    return <FixWithAgentButton pending={fix.isPending} onFix={() => fix.mutate({ sourceId, stream: only })} />
  }
  return (
    <FixWithAgentMenu
      targets={streams}
      pending={fix.isPending}
      onFix={(stream) => fix.mutate({ sourceId, stream })}
    />
  )
}

function FailingNote({
  source,
  failed = false,
  report,
}: {
  source: SourceOverview
  failed?: boolean
  report: ReactNode
}) {
  const failing = failingStreams(source)
  const fixable = failing.filter((stream) => stream.fixable).map((stream) => stream.stream)
  const needYou = failing.filter((stream) => stream.health === 'needs_you')
  const behind = failing.filter((stream) => stream.health === 'behind')
  const groups = [
    { label: `${needYouLine(tableCount(source, needYou))}:`, streams: needYou },
    { label: `${plural(tableCount(source, behind), 'table')} didn't sync:`, streams: behind },
  ].filter((group) => group.streams.length > 0)
  const hasAction = fixable.length > 0 || Boolean(report)
  return (
    <PanelNotice
      tone={failed ? 'error' : 'warning'}
      icon={failed ? <ErrorIcon /> : <WarningIcon />}
      action={
        hasAction ? (
          <>
            <FixStreams sourceId={source.id} streams={fixable} />
            {report}
          </>
        ) : undefined
      }
    >
      <div className="-my-0.5 flex flex-wrap items-center gap-1.5">
        {groups.map((group) => (
          <Fragment key={group.label}>
            <span>{group.label}</span>
            {group.streams.map((stream) => (
              <FailingStreamName key={stream.stream} stream={stream} />
            ))}
          </Fragment>
        ))}
      </div>
    </PanelNotice>
  )
}

function WarningsNote({ warnings }: { warnings: string[] }) {
  return (
    <PanelNotice tone="muted" icon={<WarningIcon />}>
      <ul className="flex min-w-0 flex-col gap-1">
        {warnings.map((warning) => (
          <li key={warning}>{warning}</li>
        ))}
      </ul>
    </PanelNotice>
  )
}

function PausedNote({ stalled, note }: { stalled: boolean; note: string | undefined }) {
  return (
    <PanelNotice tone="muted" icon={<CirclePauseIcon />}>
      {stalled
        ? `Sync stalled — ${note ?? 'no progress'} while the connector started or between streams. What ` +
          'it committed was kept.'
        : 'The schedule is paused because recent syncs stalled while starting or between streams. ' +
          'Run Sync now to resume.'}
    </PanelNotice>
  )
}

function ChangeNotes({ connectorName, changes }: { connectorName: string; changes: SourceChangeNotes }) {
  return (
    <PanelNotice tone="muted" icon={<InfoIcon />}>
      <div className="flex min-w-0 flex-col gap-1">
        <span>An app update changed {connectorName}'s tables. Models that read them may need updating.</span>
        {changes.map((change) => (
          <span key={change.version} className="text-foreground">
            <span className="font-medium">{change.version}:</span> {change.note}
          </span>
        ))}
      </div>
    </PanelNotice>
  )
}
