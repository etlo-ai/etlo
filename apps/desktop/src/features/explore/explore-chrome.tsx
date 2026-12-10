import { LinkIcon } from 'lucide-react'
import { CopyIcon, SqlIcon } from '~/components/icons'
import { BackButton } from '~/components/back-button'
import { PageTitle } from '~/components/page-title'
import { Alert, AlertAction, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { PageHeader, PageHeaderActions, PageHeaderLeading } from '~/components/ui/page-header'
import { FilterBar, type FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { MetricInfoPopover } from '~/features/dashboard/widgets/metric-info-popover'
import { GrainSegments } from '~/features/explore/explore-controls'
import type { ExploreUrlActions } from '~/features/explore/use-explore-url'
import type { DashboardFilter, ExploreData, WidgetDef } from '~/lib/engine'

export interface CutControls {
  grain: DashboardFilter | undefined
  periods: DashboardFilter[]
  side: DashboardFilter[]
}

interface ExploreBarProps {
  backTo: string
  answered: boolean
  onBack: () => void
  onCopyLink: () => void
  onCopyData: () => void
  onViewSql: () => void
}

export function ExploreBackBar({ backTo, onBack }: Pick<ExploreBarProps, 'backTo' | 'onBack'>) {
  return (
    <PageHeader>
      <PageHeaderLeading hasBack>
        <BackButton labelled to={backTo} onClick={onBack} />
      </PageHeaderLeading>
    </PageHeader>
  )
}

export function ExploreBar({ backTo, answered, onBack, onCopyLink, onCopyData, onViewSql }: ExploreBarProps) {
  return (
    <PageHeader>
      <PageHeaderLeading hasBack>
        <BackButton labelled to={backTo} onClick={onBack} />
      </PageHeaderLeading>
      <PageHeaderActions>
        <Button variant="ghost" size="icon" aria-label="Copy link" tooltip="Copy link" onClick={onCopyLink}>
          <LinkIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="Copy data"
          tooltip="Copy data"
          disabled={!answered}
          onClick={onCopyData}
        >
          <CopyIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon"
          aria-label="View SQL"
          tooltip="View SQL"
          disabled={!answered}
          onClick={onViewSql}
        >
          <SqlIcon />
        </Button>
      </PageHeaderActions>
    </PageHeader>
  )
}

export function ExploreHeader({
  widget,
  metricInfo,
}: {
  widget: WidgetDef
  metricInfo?: ExploreData['widget']['metricInfo']
}) {
  return (
    <PageTitle
      description={widget.description}
      actions={metricInfo && <MetricInfoPopover info={metricInfo} />}
    >
      {widget.title}
    </PageTitle>
  )
}

export function StaleLinkNotice({ dropped, onDismiss }: { dropped: string[]; onDismiss: () => void }) {
  if (dropped.length === 0) return null
  return (
    <Alert variant="muted">
      <AlertDescription>
        This link asked for something the widget no longer has, so it was left out: {dropped.join(', ')}.
      </AlertDescription>
      <AlertAction>
        <Button variant="ghost" size="sm" onClick={onDismiss}>
          Dismiss
        </Button>
      </AlertAction>
    </Alert>
  )
}

interface TimeBarProps {
  dashboardId: string
  controls: CutControls
  data: ExploreData
  filterState: FilterState
  actions: ExploreUrlActions
}

export function TimeBar({ dashboardId, controls, data, filterState, actions }: TimeBarProps) {
  const { grain, periods } = controls
  return (
    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 empty:hidden">
      {grain && (
        <GrainSegments
          label={grain.label}
          value={filterState[grain.id] ?? grain.default ?? null}
          onPick={(value) => actions.applyFilter(grain.id, value)}
        />
      )}
      {periods.length > 0 && (
        <div className="ms-auto">
          <FilterBar
            dashboardId={dashboardId}
            filters={periods}
            state={filterState}
            onChange={actions.replaceFilters}
            resolvedGrain={data.widget.grain}
            problems={data.filterProblems}
          />
        </div>
      )}
    </div>
  )
}
