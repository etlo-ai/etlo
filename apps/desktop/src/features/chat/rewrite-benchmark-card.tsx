import { ChevronDownIcon } from 'lucide-react'
import { MetricsIcon } from '~/components/icons'
import { Status } from '~/components/status'
import { Badge } from '~/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { cn } from '~/lib/cn'
import { BOXED_STEP, STEP_COLLAPSIBLE, STEP_DISCLOSURE, STEP_QUOTE } from './boxed-step'
import {
  rewriteBenchmarkView,
  type RewriteBenchmarkMetrics,
  type RewriteBenchmarkView,
  type VerifyRewritePart,
} from './rewrite-benchmark-view'
import { SqlBlock } from './tool-line'

interface RewriteBenchmarkCardProps {
  part: VerifyRewritePart
  streaming: boolean
}

function StatusBadge({ view }: { view: RewriteBenchmarkView }) {
  if (view.tone === 'checking' || view.tone === 'stopped') {
    return (
      <span data-step-pop="" className="flex shrink-0">
        <Status
          tone={view.tone === 'checking' ? 'info' : 'idle'}
          label={view.label}
          pending={view.tone === 'checking'}
        />
      </span>
    )
  }
  if (view.tone === 'failed' || view.tone === 'differs') {
    return (
      <span data-step-pop="" className="flex shrink-0">
        <Status tone="error" label={view.label} />
      </span>
    )
  }
  const variant =
    view.badgeTone === 'success' ? 'success' : view.badgeTone === 'warning' ? 'warning' : 'secondary'
  return (
    <Badge variant={variant} data-step-pop="" className="tabular-nums">
      {view.label}
    </Badge>
  )
}

function BenchmarkRow({
  label,
  pct,
  time,
  meta,
  showMeta,
  tone,
}: {
  label: string
  pct: number
  time: string
  meta: string | null
  showMeta: boolean
  tone: 'before' | 'faster' | 'slower' | 'neutral'
}) {
  const isAfter = tone !== 'before'
  const fillClass =
    tone === 'faster'
      ? 'bg-success/80'
      : tone === 'slower'
        ? 'bg-warning/80'
        : tone === 'neutral'
          ? 'bg-ring'
          : 'bg-faint-foreground'
  return (
    <>
      <span className={cn('text-2xs', isAfter ? 'text-foreground font-medium' : 'text-muted-foreground')}>
        {label}
      </span>
      <div className="bg-muted h-1.5 w-full overflow-hidden rounded-full">
        <div className={cn('h-full rounded-full', fillClass)} style={{ width: `${pct}%` }} />
      </div>
      <span
        className={cn(
          'text-right text-xs tabular-nums',
          isAfter ? 'text-foreground font-medium' : 'text-muted-foreground',
        )}
      >
        {time}
      </span>
      {showMeta && (
        <span className="text-muted-foreground text-right text-2xs tabular-nums">{meta ?? ''}</span>
      )}
    </>
  )
}

function BenchmarkBars({ metrics, summary }: { metrics: RewriteBenchmarkMetrics; summary: string | null }) {
  const afterTone = metrics.faster ? 'faster' : metrics.slower ? 'slower' : 'neutral'
  const showMeta = metrics.beforeMeta !== null || metrics.afterMeta !== null
  const notes = [summary, ...metrics.highlights].filter((item): item is string => Boolean(item))
  return (
    <div className="flex flex-col gap-1.5">
      <div
        className={cn(
          'grid items-center gap-x-3 gap-y-1.5',
          showMeta ? 'grid-cols-[2.75rem_minmax(0,1fr)_auto_auto]' : 'grid-cols-[2.75rem_minmax(0,1fr)_auto]',
        )}
      >
        <BenchmarkRow
          label="Before"
          pct={metrics.beforePct}
          time={metrics.beforeTime}
          meta={metrics.beforeMeta}
          showMeta={showMeta}
          tone="before"
        />
        <BenchmarkRow
          label="After"
          pct={metrics.afterPct}
          time={metrics.afterTime}
          meta={metrics.afterMeta}
          showMeta={showMeta}
          tone={afterTone}
        />
      </div>
      {notes.length > 0 && <p className="text-muted-foreground text-2xs tabular-nums">{notes.join(' · ')}</p>}
    </div>
  )
}

function SqlCompare({
  originalSql,
  candidateSql,
  complete,
}: {
  originalSql: string | null
  candidateSql: string | null
  complete: boolean
}) {
  if (!originalSql && !candidateSql) return null
  return (
    <Collapsible>
      <CollapsibleTrigger className={cn(STEP_DISCLOSURE, 'group/sql w-fit text-2xs')}>
        <span>Compare SQL</span>
        <ChevronDownIcon className="size-3 shrink-0 transition-transform group-aria-expanded/sql:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className={STEP_COLLAPSIBLE}>
        <div className="border-divider mt-2 flex flex-col gap-2 border-t pt-2">
          {originalSql && (
            <div className="flex flex-col gap-1">
              <span className="text-muted-foreground text-2xs">Before</span>
              <SqlBlock sql={originalSql} complete={complete} />
            </div>
          )}
          {candidateSql && (
            <div className="flex flex-col gap-1">
              <span className="text-muted-foreground text-2xs">After</span>
              <SqlBlock sql={candidateSql} complete={complete} />
            </div>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function RewriteBenchmarkCard({ part, streaming }: RewriteBenchmarkCardProps) {
  const view = rewriteBenchmarkView(part, streaming)
  const complete = part.state !== 'input-streaming'
  return (
    <div className={cn(BOXED_STEP, 'gap-3')} data-step-card="" data-rewrite-card={view.tone}>
      <div className="flex min-w-0 items-center gap-2">
        <MetricsIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="min-w-0 flex-1 truncate font-medium">{view.title}</span>
        <span className="flex shrink-0">
          <StatusBadge view={view} />
        </span>
      </div>

      {view.tone === 'verified' &&
        (view.metrics ? (
          <BenchmarkBars metrics={view.metrics} summary={view.summary} />
        ) : (
          view.summary && <p className="text-muted-foreground text-2xs tabular-nums">{view.summary}</p>
        ))}

      {view.tone === 'differs' && <p className={STEP_QUOTE}>{view.detail}</p>}

      {view.tone === 'failed' && <p className={STEP_QUOTE}>{view.errorText}</p>}

      <SqlCompare originalSql={view.originalSql} candidateSql={view.candidateSql} complete={complete} />
    </div>
  )
}
