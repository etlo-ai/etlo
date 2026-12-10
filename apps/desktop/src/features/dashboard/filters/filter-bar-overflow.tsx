import type { ReactNode } from 'react'
import { RotateCcwIcon } from 'lucide-react'
import { GroupLabel } from '~/components/group-label'
import { Button } from '~/components/ui/button'
import { FilterChip } from '~/components/ui/filter-chip'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import type { FilterState } from '~/features/dashboard/filters/dashboard-filters'
import { createFilterPopoverStore } from '~/features/dashboard/filters/dashboard-filters-store'
import { createFilterBarOverflowStore } from '~/features/dashboard/filters/filter-bar-overflow-store'
import {
  filterReading,
  filterSupportsConditions,
  type ShownFilter,
} from '~/features/dashboard/filters/filter-reading'
import { stepPeriod } from '~/features/dashboard/filters/period-step'
import { useDaysNote, useProjectToday } from '~/features/dashboard/filters/project-today'
import { useProjectWeekStart } from '~/lib/project'
import {
  FILTER_OVERFLOW_IDS_ATTRIBUTE,
  FILTER_OVERFLOW_TRIGGER_ATTRIBUTE,
} from '~/features/dashboard/text/live-value-go-to'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { FilterCapabilities } from '~/lib/engine'
import { cn } from '~/lib/cn'

interface FilterBarOverflowProps {
  shown: readonly ShownFilter[]
  state: FilterState
  filterCapabilities?: FilterCapabilities
  onResetAll: () => void
  onResetMany: (ids: readonly string[]) => void
  renderSlot: (shown: ShownFilter) => ReactNode
}

function InputProbeChip({ label, value }: { label: string; value: ShownFilter['value'] }) {
  const committed = value !== null && String(value) !== ''
  return (
    <span className="inline-flex h-7.5 shrink-0 items-center gap-2 border border-transparent px-3 text-ui whitespace-nowrap">
      <span className="inline-flex items-center gap-1.5">
        <span className="inline-block size-3.5 shrink-0" />
        <span className="max-w-36 truncate">{label}</span>
      </span>
      <span className="max-w-32 min-w-12 truncate px-3">{committed ? String(value) : 'Any'}</span>
      {committed && <span className="inline-block size-6 shrink-0" />}
    </span>
  )
}

function ButtonProbeChip({
  shown,
  steppable,
  hasDaysNote,
}: {
  shown: ShownFilter
  steppable: boolean
  hasDaysNote: boolean
}) {
  const reading = filterReading(shown)
  const isSelect = shown.filter.type === 'select'
  const showValue = !isSelect || reading.active
  return (
    <span className="inline-flex shrink-0 items-center whitespace-nowrap">
      {steppable && <span className="inline-block size-7.5 shrink-0" />}
      <span
        className={cn(
          'inline-flex h-7.5 max-w-72 items-center gap-1.5 border border-transparent pr-2 pl-3 text-ui',
          steppable && '-ml-px',
        )}
      >
        {!isSelect && <span className="inline-block size-3.5 shrink-0" />}
        <span>{shown.filter.label}</span>
        {showValue && <span className="truncate font-medium">{reading.text}</span>}
        {hasDaysNote && <span className="inline-block size-3.5 shrink-0" />}
        <span className="inline-block size-3 shrink-0" />
      </span>
      {steppable && <span className="-ml-px inline-block size-7.5 shrink-0" />}
    </span>
  )
}

function ProbeChip({
  shown,
  filterCapabilities,
}: {
  shown: ShownFilter
  filterCapabilities?: FilterCapabilities
}) {
  const today = useProjectToday()
  const weekStart = useProjectWeekStart()
  const hasDaysNote = useDaysNote() !== null
  const { filter, value } = shown

  if (
    (filter.type === 'number' || filter.type === 'text') &&
    !filterSupportsConditions(filterCapabilities, filter.id)
  ) {
    return <InputProbeChip label={filter.label} value={value} />
  }

  const isDate = filter.type === 'date_range'
  const period = typeof value === 'string' ? value : 'all_time'
  const steppable = isDate && stepPeriod(period, 'back', today, weekStart) !== null
  return <ButtonProbeChip shown={shown} steppable={steppable} hasDaysNote={isDate && hasDaysNote} />
}

interface OverflowMenuProps {
  overflow: readonly ShownFilter[]
  allHidden: boolean
  state: FilterState
  onResetMany: (ids: readonly string[]) => void
  renderSlot: (shown: ShownFilter) => ReactNode
}

function isLiveValuePress(event: Event): boolean {
  return event.target instanceof Element && event.target.closest('[data-slot="live-value"]') !== null
}

function OverflowMenu({ overflow, allHidden, state, onResetMany, renderSlot }: OverflowMenuProps) {
  const popover = useLocalStore(createFilterPopoverStore)
  const open = useStore(popover)
  const overflowIds = overflow.map((one) => one.filter.id)
  const activeIds = overflowIds.filter((id) => Object.hasOwn(state, id))
  const triggerText = allHidden ? `Filters (${overflow.length})` : `+${overflow.length} more`
  const headingText = allHidden ? `Filters (${overflow.length})` : `More filters (${overflow.length})`

  return (
    <Popover
      open={open}
      onOpenChange={(next, details) => {
        if (!next && details.reason === 'outside-press' && details.event && isLiveValuePress(details.event)) {
          return
        }
        popover.setOpen(next)
      }}
    >
      <PopoverTrigger
        render={
          <FilterChip
            label={triggerText}
            active={activeIds.length > 0}
            trailing="chevron"
            {...{
              [FILTER_OVERFLOW_TRIGGER_ATTRIBUTE]: '',
              [FILTER_OVERFLOW_IDS_ATTRIBUTE]: JSON.stringify(overflowIds),
            }}
            className="shrink-0 tabular-nums"
          >
            {activeIds.length > 0 && (
              <span className="bg-primary text-primary-foreground flex size-4 items-center justify-center rounded-full text-2xs font-medium">
                {activeIds.length}
              </span>
            )}
          </FilterChip>
        }
      />
      <PopoverContent align="start" className="w-84">
        <div className="flex h-6 items-center justify-between">
          <GroupLabel>{headingText}</GroupLabel>
          {activeIds.length > 0 && (
            <Button variant="ghost" size="sm" onClick={() => onResetMany(activeIds)}>
              Reset hidden
            </Button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">{overflow.map((one) => renderSlot(one))}</div>
      </PopoverContent>
    </Popover>
  )
}

function useFilterBarOverflow(count: number) {
  const store = useLocalStore(() => createFilterBarOverflowStore(count))
  const visibleCount = useStore(store)
  return {
    containerRef: store.observeContainer,
    probeRef: store.observeProbe,
    visibleCount,
  }
}

export function FilterBarOverflow({
  shown,
  state,
  filterCapabilities,
  onResetAll,
  onResetMany,
  renderSlot,
}: FilterBarOverflowProps) {
  const { containerRef, probeRef, visibleCount } = useFilterBarOverflow(shown.length)
  const clamped = Math.min(visibleCount, shown.length)
  const inline = shown.slice(0, clamped)
  const overflow = shown.slice(clamped)
  const changedCount = Object.keys(state).length
  const changed = changedCount > 0

  return (
    <div
      ref={containerRef}
      className="relative flex h-7.5 items-center gap-2"
      role="toolbar"
      aria-label="Dashboard filters"
    >
      <div aria-hidden className="pointer-events-none invisible absolute inset-0 overflow-hidden">
        <div ref={probeRef} className="flex w-max flex-nowrap items-center gap-2">
          {shown.map((one) => (
            <ProbeChip key={one.filter.id} shown={one} filterCapabilities={filterCapabilities} />
          ))}
        </div>
      </div>

      <div className="flex min-w-0 items-center gap-2 overflow-clip [overflow-clip-margin:4px]">
        {inline.map((one) => renderSlot(one))}
        {overflow.length > 0 && (
          <OverflowMenu
            overflow={overflow}
            allHidden={inline.length === 0}
            state={state}
            onResetMany={onResetMany}
            renderSlot={renderSlot}
          />
        )}
      </div>

      <Button
        variant="ghost"
        size="default"
        aria-hidden={!changed}
        tabIndex={changed ? 0 : -1}
        disabled={!changed}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onResetAll}
        className={cn('w-22 shrink-0 justify-start tabular-nums', !changed && 'invisible')}
      >
        <RotateCcwIcon data-icon="inline-start" />
        {changedCount > 1 ? `Reset · ${changedCount}` : 'Reset'}
      </Button>
    </div>
  )
}
