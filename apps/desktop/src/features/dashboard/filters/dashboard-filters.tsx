import type { ReactNode } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { CheckIcon, HashIcon, RotateCcwIcon, SearchIcon, XIcon } from 'lucide-react'
import { CalendarRangeIcon, ErrorIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { FILTER_CHIP_ACTIVE, FILTER_CHIP_SURFACE, FilterChip } from '~/components/ui/filter-chip'
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from '~/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { filterOptionsQuery } from '~/features/dashboard/dashboard-data'
import { ConditionFilter } from '~/features/dashboard/filters/condition-filter'
import {
  createFilterBarResetStore,
  createFilterPopoverStore,
} from '~/features/dashboard/filters/dashboard-filters-store'
import { DateRangeFilter } from '~/features/dashboard/filters/date-range-filter'
import { FilterBarOverflow } from '~/features/dashboard/filters/filter-bar-overflow'
import {
  DaysNote,
  FilterClearButton,
  StepButton,
  useFilterDraft,
} from '~/features/dashboard/filters/filter-controls'
import {
  filterSupportsConditions,
  shownFilters,
  type FilterProblems,
  type ShownFilter,
} from '~/features/dashboard/filters/filter-reading'
import { GRAIN_CHOICES, GRAIN_LABELS, grainChipLabel } from '~/features/dashboard/filters/grain'
import { SelectFilter } from '~/features/dashboard/filters/select-filter'
import { FILTER_CONTROL_ATTRIBUTE } from '~/features/dashboard/text/live-value-go-to'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { DashboardFilter, FilterCapabilities, FilterValue, Grain } from '~/lib/engine'
import { cn } from '~/lib/cn'
import { ItemButton } from '~/components/ui/item'

export { DaysNote, StepButton }

export type FilterState = Record<string, FilterValue>

export interface FilterHoverHandlers {
  onEnter: (filterId: string) => void
  onLeave: (filterId: string) => void
  onClear: () => void
}

interface FilterBarProps {
  dashboardId: string
  filters: DashboardFilter[]
  state: FilterState
  onChange: (state: FilterState) => void
  resolvedGrain?: Grain | null
  problems: FilterProblems
  filterCapabilities?: FilterCapabilities
  edit?: FilterBarEdit
  filterHover?: FilterHoverHandlers
  overflow?: 'popover' | 'wrap'
}

export interface FilterBarEdit {
  chip: (shown: ShownFilter) => ReactNode
  end: ReactNode
}

export function withFilterValue(
  filters: readonly DashboardFilter[],
  state: FilterState,
  id: string,
  value: FilterValue,
): FilterState {
  const filter = filters.find((candidate) => candidate.id === id)
  if (!filter) return state
  const rest = { ...state }
  delete rest[id]
  return JSON.stringify(value) === JSON.stringify(filter.default ?? null) ? rest : { ...rest, [id]: value }
}

export function FilterBar({
  dashboardId,
  filters,
  state,
  onChange,
  resolvedGrain = null,
  problems,
  filterCapabilities,
  edit,
  filterHover,
  overflow = 'wrap',
}: FilterBarProps) {
  const queryClient = useQueryClient()
  const options = useQuery(filterOptionsQuery(dashboardId, filters, state, queryClient))
  const draftReset = useLocalStore(createFilterBarResetStore)
  const resetEpoch = useStore(draftReset)
  const set = (id: string, value: FilterValue) => onChange(withFilterValue(filters, state, id, value))
  const clearIds = (ids: readonly string[]) => {
    const rest = { ...state }
    let removed = false
    for (const id of ids) {
      if (!Object.hasOwn(rest, id)) continue
      delete rest[id]
      removed = true
    }
    if (removed) {
      filterHover?.onClear()
      onChange(rest)
    }
  }
  const resetAll = () => {
    filterHover?.onClear()
    draftReset.bump()
    onChange({})
  }
  const changed = Object.keys(state).length > 0
  const control = (shown: ShownFilter) => {
    const { filter, value } = shown
    if (edit) return edit.chip(shown)
    const onClear = Object.hasOwn(state, filter.id) ? () => clearIds([filter.id]) : undefined
    switch (filter.type) {
      case 'date_range':
        return (
          <DateRangeFilter
            filter={filter}
            value={value}
            onChange={(v) => set(filter.id, v)}
            onClear={onClear}
          />
        )
      case 'select':
        return (
          <SelectFilter
            filter={filter}
            value={value}
            options={shown.labels}
            loading={options.isPending && shown.labels === undefined}
            supportsConditions={filterSupportsConditions(filterCapabilities, filter.id)}
            onChange={(v) => set(filter.id, v)}
            onClear={onClear}
          />
        )
      case 'number':
        return filterSupportsConditions(filterCapabilities, filter.id) ? (
          <ConditionFilter
            filter={filter}
            value={value}
            onChange={(v) => set(filter.id, v)}
            onClear={onClear}
          />
        ) : (
          <InputFilter
            filter={filter}
            value={value}
            numeric
            resetEpoch={resetEpoch}
            onChange={(v) => set(filter.id, v)}
          />
        )
      case 'grain':
        return (
          <GrainFilter
            filter={filter}
            value={value}
            resolved={resolvedGrain}
            onChange={(v) => set(filter.id, v)}
            onClear={onClear}
          />
        )
      case 'text':
        return filterSupportsConditions(filterCapabilities, filter.id) ? (
          <ConditionFilter
            filter={filter}
            value={value}
            onChange={(v) => set(filter.id, v)}
            onClear={onClear}
          />
        ) : (
          <InputFilter
            filter={filter}
            value={value}
            resetEpoch={resetEpoch}
            onChange={(v) => set(filter.id, v)}
          />
        )
    }
  }

  const shown = shownFilters(filters, state, options.data, resolvedGrain, problems)
  const withProblems = shown.filter((filter) => filter.problem !== null)
  const renderSlot = (one: ShownFilter) => (
    <span
      key={one.filter.id}
      {...{ [FILTER_CONTROL_ATTRIBUTE]: one.filter.id }}
      onMouseEnter={!edit && filterHover ? () => filterHover.onEnter(one.filter.id) : undefined}
      onMouseLeave={!edit && filterHover ? () => filterHover.onLeave(one.filter.id) : undefined}
      className={cn(
        'inline-flex shrink-0 rounded-md',
        one.problem !== null && 'ring-destructive/40 dark:ring-destructive/50 ring-2',
      )}
    >
      {control(one)}
    </span>
  )

  return (
    <div className="flex flex-col gap-2">
      {overflow === 'popover' && !edit ? (
        <FilterBarOverflow
          key={shown.length}
          shown={shown}
          state={state}
          filterCapabilities={filterCapabilities}
          onResetAll={resetAll}
          onResetMany={clearIds}
          renderSlot={renderSlot}
        />
      ) : (
        <div className="flex flex-wrap items-center gap-2" role="toolbar" aria-label="Dashboard filters">
          {shown.map(renderSlot)}
          {edit?.end}
          {changed && !edit && (
            <Button variant="ghost" onMouseDown={(event) => event.preventDefault()} onClick={resetAll}>
              <RotateCcwIcon data-icon="inline-start" />
              Reset
            </Button>
          )}
        </div>
      )}
      {withProblems.map(({ filter, problem }) => (
        <p key={filter.id} className="text-destructive-foreground flex items-start gap-1.5 text-xs">
          <ErrorIcon className="mt-px size-3.5 shrink-0" aria-hidden />
          {problem}
        </p>
      ))}
    </div>
  )
}

const choiceLabel = (choice: Grain | 'auto') => (choice === 'auto' ? 'Auto' : GRAIN_LABELS[choice])

function GrainFilter({
  filter,
  value,
  resolved,
  onChange,
  onClear,
}: {
  filter: DashboardFilter
  value: FilterValue
  resolved: Grain | null
  onChange: (v: FilterValue) => void
  onClear?: () => void
}) {
  const popover = useLocalStore(createFilterPopoverStore)
  const open = useStore(popover)
  const current = GRAIN_CHOICES.find((choice) => choice === value) ?? null

  return (
    <span className="relative inline-flex">
      <Popover open={open} onOpenChange={popover.setOpen}>
        <PopoverTrigger
          render={
            <FilterChip
              label={filter.label}
              value={grainChipLabel(value, resolved)}
              active={current !== null && current !== filter.default}
              icon={<CalendarRangeIcon />}
              trailing={onClear ? 'clear-slot' : 'chevron'}
            />
          }
        />
        <PopoverContent variant="list" align="start" className="w-36">
          <div role="listbox" aria-label={filter.label} className="flex flex-col gap-0.5 p-1">
            {GRAIN_CHOICES.map((grain) => (
              <ItemButton
                key={grain}
                size="row"
                selected={current === grain}
                role="option"
                aria-selected={current === grain}
                className="justify-between"
                onClick={() => {
                  onChange(grain)
                  popover.close()
                }}
              >
                {choiceLabel(grain)}
                {current === grain && <CheckIcon className="size-3.5" />}
              </ItemButton>
            ))}
          </div>
        </PopoverContent>
      </Popover>
      {onClear && <FilterClearButton label={filter.label} onClear={onClear} />}
    </span>
  )
}

function InputFilter({
  filter,
  value,
  numeric = false,
  resetEpoch,
  onChange,
}: {
  filter: DashboardFilter
  value: FilterValue
  numeric?: boolean
  resetEpoch: number
  onChange: (v: FilterValue) => void
}) {
  const committed = value === null ? '' : String(value)
  const { shown: typed, enter, letGo } = useFilterDraft<string>(`${committed}\0${resetEpoch}`)
  const shown = typed ?? committed
  const commit = () => {
    if (typed === undefined) return
    const text = shown.trim()
    letGo({ type: 'committed' })
    if (text === committed) return
    if (numeric && text !== '' && !Number.isFinite(Number(text))) return
    onChange(text === '' ? null : numeric ? Number(text) : text)
  }
  return (
    <InputGroup className={cn(FILTER_CHIP_SURFACE, 'w-auto', committed && FILTER_CHIP_ACTIVE)}>
      <InputGroupAddon className="min-w-0 gap-1.5 pl-3 font-normal">
        {numeric ? <HashIcon /> : <SearchIcon />}
        <Tooltip type="label" truncatedOnly>
          <TooltipTrigger render={<span className="max-w-36 truncate" />}>{filter.label}</TooltipTrigger>
          <TooltipContent>{filter.label}</TooltipContent>
        </Tooltip>
      </InputGroupAddon>
      <InputGroupInput
        className="field-sizing-content w-auto max-w-32 min-w-12 flex-none"
        inputMode={numeric ? 'decimal' : undefined}
        value={shown}
        placeholder="Any"
        aria-label={filter.label}
        onChange={(e) => enter(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') letGo({ type: 'escape-pressed' })
        }}
      />
      {committed && (
        <InputGroupAddon align="inline-end">
          <InputGroupButton
            size="icon-xs"
            aria-label={`Clear ${filter.label}`}
            tooltip={`Clear ${filter.label}`}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              letGo({ type: 'committed' })
              onChange(null)
            }}
          >
            <XIcon />
          </InputGroupButton>
        </InputGroupAddon>
      )}
    </InputGroup>
  )
}
