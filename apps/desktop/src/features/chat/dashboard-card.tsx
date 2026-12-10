import { ChevronDownIcon } from 'lucide-react'
import { Status } from '~/components/status'
import { Badge } from '~/components/ui/badge'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { DashboardIcon } from '~/components/icons'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { OpenDashboardButton } from '~/features/dashboard/open-dashboard-button'
import { plural } from '~/lib/format'
import { cn } from '~/lib/cn'
import { BOXED_STEP, STEP_COLLAPSIBLE, STEP_DISCLOSURE, STEP_QUOTE } from './boxed-step'
import {
  dashboardCardView,
  type DashboardCardError,
  type DashboardCardSuggestion,
  type DashboardCardTone,
  type SaveDashboardPart,
} from './dashboard-card-view'

const STATUS_TONE: Record<Exclude<DashboardCardTone, 'saved'>, 'idle' | 'info' | 'error'> = {
  building: 'info',
  checking: 'info',
  stopped: 'idle',
  refused: 'error',
  failed: 'error',
}

interface DashboardCardProps {
  part: SaveDashboardPart
  streaming: boolean
  onOpenDashboard: (id: string) => void
}

function StatusBadge({ tone, label }: { tone: Exclude<DashboardCardTone, 'saved'>; label: string }) {
  return (
    <span data-step-pop="" className="flex shrink-0">
      <Status tone={STATUS_TONE[tone]} label={label} pending={tone === 'building' || tone === 'checking'} />
    </span>
  )
}

function WidgetChips({
  widgets,
  moreWidgets,
  activeWidget,
}: {
  widgets: readonly string[]
  moreWidgets: number
  activeWidget: string | null
}) {
  if (widgets.length === 0) return null
  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {widgets.map((widget, index) => {
        const active = widget === activeWidget
        return (
          <Badge key={index} variant={active ? 'info' : 'outline'} data-step-chip="" className="max-w-44">
            <span className="truncate">{widget}</span>
          </Badge>
        )
      })}
      {moreWidgets > 0 && (
        <span data-step-pop="" className="text-muted-foreground px-0.5 text-2xs tabular-nums">
          +{moreWidgets} more
        </span>
      )}
    </div>
  )
}

function RefusedErrors({ errors }: { errors: readonly DashboardCardError[] }) {
  if (errors.length === 0) return null
  const [only] = errors
  const preview = errors.length === 1 && only ? only.summary : null
  return (
    <Collapsible>
      <CollapsibleTrigger className={cn(STEP_DISCLOSURE, 'group/errors w-full')}>
        <span className="shrink-0 tabular-nums">{plural(errors.length, 'issue')}</span>
        {preview && <span className="min-w-0 truncate">· {preview}</span>}
        <ChevronDownIcon className="size-3.5 shrink-0 transition-transform group-aria-expanded/errors:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className={STEP_COLLAPSIBLE}>
        <div className="pt-2">
          <ul className="border-divider flex max-h-64 flex-col gap-2 overflow-y-auto border-t pt-2">
            {errors.map((entry, index) => (
              <Tooltip key={`${index}-${entry.target?.text ?? ''}:${entry.detail}`}>
                <TooltipTrigger
                  render={<li className="border-destructive/40 flex flex-col gap-0.5 border-l-2 pl-3" />}
                >
                  {entry.target && (
                    <span
                      className={cn(
                        'text-foreground truncate font-medium',
                        entry.target.kind === 'code' && 'font-mono',
                      )}
                    >
                      {entry.target.text}
                    </span>
                  )}
                  <span className="text-muted-foreground break-words">{entry.summary}</span>
                </TooltipTrigger>
                <TooltipContent>{entry.detail}</TooltipContent>
              </Tooltip>
            ))}
          </ul>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function SavedSuggestions({ suggestions }: { suggestions: readonly DashboardCardSuggestion[] }) {
  if (suggestions.length === 0) return null
  const [only] = suggestions
  const preview = suggestions.length === 1 && only ? only.message : null
  return (
    <Collapsible>
      <CollapsibleTrigger className={cn(STEP_DISCLOSURE, 'group/suggestions w-full')}>
        <span className="shrink-0 tabular-nums">{plural(suggestions.length, 'suggestion')}</span>
        {preview && <span className="min-w-0 truncate">· {preview}</span>}
        <ChevronDownIcon className="size-3.5 shrink-0 transition-transform group-aria-expanded/suggestions:rotate-180" />
      </CollapsibleTrigger>
      <CollapsibleContent className={STEP_COLLAPSIBLE}>
        <div className="pt-2">
          <ul className="border-divider flex max-h-64 flex-col gap-2 overflow-y-auto border-t pt-2">
            {suggestions.map((entry, index) => (
              <li
                key={`${index}-${entry.code}:${entry.where}`}
                className="border-warning/40 flex flex-col gap-0.5 border-l-2 pl-3"
              >
                <div className="flex items-baseline justify-between gap-2">
                  <span className="text-foreground break-words">{entry.message}</span>
                  <span className="text-faint-foreground shrink-0 font-mono text-2xs">{entry.code}</span>
                </div>
                {entry.fix !== '' && <span className="text-muted-foreground break-words">{entry.fix}</span>}
              </li>
            ))}
          </ul>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function DashboardCard({ part, streaming, onOpenDashboard }: DashboardCardProps) {
  const view = dashboardCardView(part, streaming)
  return (
    <div className={cn(BOXED_STEP, 'gap-3')} data-step-card="" data-dashboard-card={view.tone}>
      <div className="flex min-w-0 items-center gap-2">
        <DashboardIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="truncate font-medium">{view.title}</span>
        <span className="text-muted-foreground min-w-0 flex-1 truncate tabular-nums">{view.summary}</span>
        {view.tone === 'saved' ? (
          <span data-step-pop="" className="flex shrink-0">
            <OpenDashboardButton
              dashboardId={view.dashboardId}
              onOpenDashboard={onOpenDashboard}
              variant="outline"
              label="Open dashboard"
            />
          </span>
        ) : (
          <StatusBadge tone={view.tone} label={view.label} />
        )}
      </div>

      <WidgetChips
        widgets={view.widgets}
        moreWidgets={view.moreWidgets}
        activeWidget={view.tone === 'building' ? view.activeWidget : null}
      />

      {view.tone === 'saved' && view.timing && (
        <p className="text-muted-foreground text-2xs tabular-nums">{view.timing}</p>
      )}

      {view.tone === 'saved' && <SavedSuggestions suggestions={view.suggestions} />}

      {view.tone === 'refused' && <RefusedErrors errors={view.errors} />}

      {view.tone === 'failed' && <p className={STEP_QUOTE}>{view.errorText}</p>}
    </div>
  )
}
