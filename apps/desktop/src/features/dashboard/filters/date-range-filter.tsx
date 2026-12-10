import { useId, useRef } from 'react'
import { parsePeriod, type Period, type StepDirection } from '@etlo/calendar'
import { CheckIcon } from 'lucide-react'
import { CalendarIcon } from '~/components/icons'
import { toDay } from '~/components/date-picker'
import { GroupLabel } from '~/components/group-label'
import { Button } from '~/components/ui/button'
import { Calendar } from '~/components/ui/calendar'
import { FilterChip } from '~/components/ui/filter-chip'
import { Input } from '~/components/ui/input'
import { Label } from '~/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { createFilterPopoverStore } from '~/features/dashboard/filters/dashboard-filters-store'
import {
  calendarDefaultMonth,
  evaluateDateRangeInputs,
  type EvaluatedDateRange,
} from '~/features/dashboard/filters/date-range-logic'
import {
  DaysNote,
  FilterClearButton,
  StepButton,
  useFilterDraft,
} from '~/features/dashboard/filters/filter-controls'
import {
  DATE_PRESET_LABELS,
  dateLabel,
  resolvedPresetSpan,
} from '~/features/dashboard/filters/filter-reading'
import { PRESET_GROUPS, stepPeriod } from '~/features/dashboard/filters/period-step'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import { useIsMobile } from '~/hooks/use-mobile'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { useProjectWeekStart } from '~/lib/project'
import type { DashboardFilter, DatePreset, FilterValue } from '~/lib/engine'
import { cn } from '~/lib/cn'
import { ItemButton } from '~/components/ui/item'

function fixedDates(value: string) {
  const parsed = parsePeriod(value)
  const days: Period = parsed.kind === 'fixed' ? parsed.days : { kind: 'all-time' }
  return {
    from: days.kind === 'span' || days.kind === 'since' ? days.first : '',
    to: days.kind === 'span' || days.kind === 'until' ? days.last : '',
  }
}

function PresetButton({
  preset,
  current,
  onPick,
}: {
  preset: DatePreset
  current: string
  onPick: (preset: DatePreset) => void
}) {
  const selected = current === preset
  return (
    <ItemButton size="row" selected={selected} className="justify-between" onClick={() => onPick(preset)}>
      {DATE_PRESET_LABELS[preset]}
      {selected && <CheckIcon className="size-3.5" />}
    </ItemButton>
  )
}

function DateRangePresets({ current, onPick }: { current: string; onPick: (preset: DatePreset) => void }) {
  return (
    <>
      <div className="border-divider flex gap-1 p-2 sm:col-start-1 sm:row-start-1 sm:border-r">
        {PRESET_GROUPS.map((group) => (
          <div key={group.heading} className="flex w-32 flex-col gap-0.5">
            <GroupLabel className="px-2 py-1.5">{group.heading}</GroupLabel>
            {group.presets.map((preset) => (
              <PresetButton key={preset} preset={preset} current={current} onPick={onPick} />
            ))}
          </div>
        ))}
      </div>
      <div className="border-divider flex items-center border-y px-2 py-3 sm:col-start-1 sm:row-start-2 sm:border-r sm:border-b-0">
        <PresetButton preset="all_time" current={current} onPick={onPick} />
      </div>
    </>
  )
}

interface DateRangeFooterProps {
  from: string
  to: string
  evaluated: EvaluatedDateRange
  onChangeFrom: (value: string) => void
  onChangeTo: (value: string) => void
}

function DateRangeFooter({ from, to, evaluated, onChangeFrom, onChangeTo }: DateRangeFooterProps) {
  const fromId = useId()
  const toId = useId()
  return (
    <div className="border-divider flex flex-wrap items-center justify-between gap-3 border-t p-3 sm:col-start-2 sm:row-start-2">
      <div className="flex items-center gap-2">
        <Label htmlFor={fromId}>From</Label>
        <Input
          id={fromId}
          type="text"
          inputMode="numeric"
          placeholder="YYYY-MM-DD"
          aria-invalid={evaluated.fromInvalid || undefined}
          value={from}
          onChange={(event) => onChangeFrom(event.target.value)}
          className="w-28 tabular-nums"
        />
        <Label htmlFor={toId}>To</Label>
        <Input
          id={toId}
          type="text"
          inputMode="numeric"
          placeholder="YYYY-MM-DD"
          aria-invalid={evaluated.toInvalid || undefined}
          value={to}
          onChange={(event) => onChangeTo(event.target.value)}
          className="w-28 tabular-nums"
        />
      </div>
      <Button type="submit" disabled={!evaluated.canSubmit}>
        Apply
      </Button>
    </div>
  )
}

interface DateRangeTriggerProps {
  label: string
  value: FilterValue
  active: boolean
  clearable: boolean
  steppable: boolean
  open: boolean
  resolvedSpan: string | null
}

function DateRangeTrigger({
  label,
  value,
  active,
  clearable,
  steppable,
  open,
  resolvedSpan,
}: DateRangeTriggerProps) {
  const trigger = (
    <PopoverTrigger
      render={
        <FilterChip
          label={label}
          value={dateLabel(value)}
          active={active}
          icon={<CalendarIcon />}
          trailing={clearable ? 'clear-slot' : 'chevron'}
          className={cn('tabular-nums', steppable && 'relative -ml-px rounded-none focus-visible:z-10')}
        >
          <DaysNote />
        </FilterChip>
      }
    />
  )
  return (
    <Tooltip disabled={open || resolvedSpan === null}>
      <TooltipTrigger render={trigger} />
      {resolvedSpan !== null && <TooltipContent side="bottom">{resolvedSpan}</TooltipContent>}
    </Tooltip>
  )
}

interface DateRangeFilterProps {
  filter: DashboardFilter
  value: FilterValue
  onChange: (value: FilterValue) => void
  onClear?: () => void
}

export function DateRangeFilter({ filter, value, onChange, onClear }: DateRangeFilterProps) {
  const popover = useLocalStore(createFilterPopoverStore)
  const open = useStore(popover)
  const groupRef = useRef<HTMLDivElement>(null)
  const groupAnchor = {
    getBoundingClientRect: () => groupRef.current?.getBoundingClientRect() ?? new DOMRect(),
  }
  const today = useProjectToday()
  const weekStart = useProjectWeekStart()
  const months = useIsMobile() ? 1 : 2
  const current = typeof value === 'string' ? value : 'all_time'
  const {
    shown: picked,
    enter: pickDays,
    letGo,
  } = useFilterDraft<{ from: string; to: string; beforeAnchor?: { from: string; to: string } }>(current)
  const { from, to } = picked ?? fixedDates(current)
  const evaluated = evaluateDateRangeInputs(from, to)
  const resolvedSpan = resolvedPresetSpan(current, today, weekStart)
  const steppable = stepPeriod(current, 'back', today, weekStart) !== null
  const startMonth = calendarDefaultMonth(from, today, months)
  const defaultMonth = startMonth ? toDay(startMonth).slice(0, 7) : undefined
  const calendarValue: [string, string] | null =
    evaluated.fromDay && evaluated.toDay ? [evaluated.fromDay, evaluated.toDay] : null

  const changeOpen = (next: boolean) => {
    if (next) letGo({ type: 'popover-opened' })
    popover.setOpen(next)
  }
  const step = (direction: StepDirection) => {
    const next = stepPeriod(current, direction, today, weekStart)
    if (next !== null) onChange(next)
  }
  const pick = (preset: DatePreset) => {
    onChange(preset)
    popover.close()
  }

  return (
    <div ref={groupRef} className="inline-flex items-center">
      {steppable && <StepButton direction="back" onStep={step} />}
      <span className="relative inline-flex focus-within:z-10">
        <Popover open={open} onOpenChange={changeOpen}>
          <DateRangeTrigger
            label={filter.label}
            value={value}
            active={current !== 'all_time'}
            clearable={onClear !== undefined}
            steppable={steppable}
            open={open}
            resolvedSpan={resolvedSpan}
          />
          <PopoverContent
            variant="list"
            align="start"
            anchor={groupAnchor}
            className="w-auto max-w-[calc(100vw-2rem)]"
          >
            <div className="grid sm:grid-cols-[auto_auto]">
              <DateRangePresets current={current} onPick={pick} />
              <form
                className="contents"
                onSubmit={(event) => {
                  event.preventDefault()
                  if (evaluated.periodValue === null) return
                  onChange(evaluated.periodValue)
                  popover.close()
                }}
              >
                <Calendar
                  className="sm:col-start-2 sm:row-start-1"
                  mode="range"
                  months={months}
                  weekStartsOn={weekStart}
                  today={today}
                  value={calendarValue}
                  defaultMonth={defaultMonth}
                  onAnchorChange={(anchor, details) => {
                    if (anchor !== null) {
                      pickDays({ from: anchor, to: '', beforeAnchor: { from, to } })
                    } else if (details.reason === 'escape-key') {
                      if (picked?.beforeAnchor) pickDays(picked.beforeAnchor)
                      else letGo({ type: 'popover-opened' })
                    }
                  }}
                  onValueChange={(next) => {
                    if (Array.isArray(next) && next.length === 2) {
                      pickDays({ from: next[0] ?? '', to: next[1] ?? '' })
                    } else {
                      pickDays({ from: '', to: '' })
                    }
                  }}
                />
                <DateRangeFooter
                  from={from}
                  to={to}
                  evaluated={evaluated}
                  onChangeFrom={(nextFrom) => pickDays({ from: nextFrom, to })}
                  onChangeTo={(nextTo) => pickDays({ from, to: nextTo })}
                />
              </form>
            </div>
          </PopoverContent>
        </Popover>
        {onClear && <FilterClearButton label={filter.label} onClear={onClear} />}
      </span>
      {steppable && <StepButton direction="forward" onStep={step} />}
    </div>
  )
}
