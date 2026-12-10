import { FilterBar, type FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { ChartTypeTiles } from '~/features/dashboard-editor/settings/chart-type-section'
import { SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import {
  AskToAddButton,
  BreakdownList,
  CalculationControl,
  ComparisonControl,
  NarrowingChips,
  type AskToAdd,
} from '~/features/explore/explore-controls'
import type { ExploreControl, MissingControl } from '~/features/explore/missing-controls'
import type { ExploreUrlActions } from '~/features/explore/use-explore-url'
import type { DashboardFilter, ExploreData, ExploreNarrowing, WidgetDef, WidgetType } from '~/lib/engine'
import { cn } from '~/lib/cn'

export interface MissingLine extends MissingControl {
  askToAdd: AskToAdd | undefined
}

interface ExplorePanelProps {
  dashboardId: string
  filters: DashboardFilter[]
  widget: WidgetDef
  data: ExploreData
  filterState: FilterState
  narrowings: ExploreNarrowing[]
  missing: MissingLine[]
  actions: ExploreUrlActions
  showRawBehind: boolean
  onToggleRawBehind: (show: boolean) => void
  className?: string
}

const SECTION = 'p-0 @4xl:p-6'
const TIME_DISPLAY_TYPES: ReadonlySet<WidgetType> = new Set<WidgetType>(['line', 'bar', 'area', 'table'])

const MISSING: Record<ExploreControl, { title: string; add: string }> = {
  breakdown: { title: 'Breakdown', add: 'Add a breakdown' },
  grain: { title: 'Grain', add: 'Add a grain' },
  rows: { title: 'Rows behind', add: 'Add its rows' },
  filters: { title: 'Fixed filters', add: '' },
}

function panelVisibility(type: WidgetType, data: ExploreData) {
  const isTimeDisplay = TIME_DISPLAY_TYPES.has(type)
  return {
    compare: isTimeDisplay && data.comparisonAvailability.status !== 'ineligible',
    calculation:
      isTimeDisplay &&
      (data.calculationAvailability.cumulative.status !== 'ineligible' ||
        data.calculationAvailability.rolling.status !== 'ineligible'),
    rawBehind: type !== 'table' && data.rawSeries !== null,
  }
}

export function ExplorePanel({
  dashboardId,
  filters,
  widget,
  data,
  filterState,
  narrowings,
  missing,
  actions,
  showRawBehind,
  onToggleRawBehind,
  className,
}: ExplorePanelProps) {
  const filtered = filters.length > 0 || narrowings.length > 0
  const show = panelVisibility(widget.type, data)
  return (
    <aside
      data-slot="explore-panel"
      aria-label="Explore controls"
      className={cn(
        'border-border grid grid-cols-[repeat(auto-fit,minmax(14rem,1fr))] items-start gap-x-8 gap-y-6 border-b px-6 py-6',
        '@4xl:divide-divider @4xl:flex @4xl:flex-col @4xl:items-stretch @4xl:gap-0 @4xl:divide-y @4xl:border-b-0 @4xl:border-l @4xl:p-0',
        className,
      )}
    >
      {data.types.length > 1 && (
        <SettingsSection title="Chart type" className={SECTION}>
          <ChartTypeTiles types={data.types} type={widget.type} onPick={actions.pickType} />
        </SettingsSection>
      )}
      {data.breakdowns.length > 0 && (
        <SettingsSection title="Breakdown" className={SECTION}>
          <BreakdownList
            options={data.breakdowns}
            breakdown={data.breakdown}
            onPick={actions.pickBreakdown}
          />
        </SettingsSection>
      )}
      {show.compare && (
        <SettingsSection title="Compare" className={SECTION}>
          <ComparisonControl
            comparison={data.comparison}
            availability={data.comparisonAvailability}
            onPick={actions.pickComparison}
            onClearBreakdown={() => actions.pickBreakdown(null)}
          />
        </SettingsSection>
      )}
      {show.calculation && (
        <SettingsSection title="Calculation" className={SECTION}>
          <CalculationControl
            calculation={data.calculation}
            availability={data.calculationAvailability}
            grain={data.widget.grain}
            hasRawSeries={show.rawBehind}
            showRawBehind={showRawBehind}
            onPick={actions.pickCalculation}
            onToggleRawBehind={onToggleRawBehind}
          />
        </SettingsSection>
      )}
      {filtered && (
        <SettingsSection title="Filters" className={SECTION}>
          <div className="flex flex-wrap items-start gap-2">
            {filters.length > 0 && (
              <FilterBar
                dashboardId={dashboardId}
                filters={filters}
                state={filterState}
                onChange={actions.replaceFilters}
                resolvedGrain={data.widget.grain}
                problems={data.filterProblems}
                filterCapabilities={data.filterCapabilities}
              />
            )}
            <NarrowingChips
              narrowings={narrowings}
              breakdowns={data.breakdowns}
              onRemove={actions.removeNarrowing}
            />
          </div>
        </SettingsSection>
      )}
      {missing.map((one) => (
        <MissingSection key={one.control} missing={one} />
      ))}
    </aside>
  )
}

function MissingSection({ missing }: { missing: MissingLine }) {
  const { title, add } = MISSING[missing.control]
  return (
    <SettingsSection title={title} description={missing.line} className={SECTION}>
      {missing.askToAdd && <AskToAddButton askToAdd={missing.askToAdd}>{add}</AskToAddButton>}
    </SettingsSection>
  )
}
