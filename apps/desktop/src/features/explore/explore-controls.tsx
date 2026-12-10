import { useId } from 'react'
import { comparisonLabel } from '@etlo/calendar'
import { CheckIcon, XIcon } from 'lucide-react'
import { ExploreIcon } from '~/components/icons'
import { AgentIcon } from '~/components/agent-icon'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { FilterChip } from '~/components/ui/filter-chip'
import { ItemButton } from '~/components/ui/item'
import { Label } from '~/components/ui/label'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { displayValue } from '~/features/dashboard/drill/drill-actions'
import { GRAIN_CHOICES, GRAIN_LABELS } from '~/features/dashboard/filters/grain'
import { rollingWindowLabel } from '~/features/explore/explore-state'
import type {
  ExploreCalculation,
  ExploreCalculationAvailability,
  ExploreComparison,
  ExploreComparisonAvailability,
  ExploreData,
  ExploreNarrowing,
  FilterValue,
  Grain,
} from '~/lib/engine'
import { humanize } from '~/lib/format'

export interface AskToAdd {
  roomToEdit: boolean
  ask: () => void
}

interface AskToAddButtonProps {
  askToAdd: AskToAdd
  children: string
}

export function AskToAddButton({ askToAdd, children }: AskToAddButtonProps) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          // HTML: a disabled button receives no pointer events, so the span takes the tooltip trigger's hover.
          <span className="flex">
            <Button
              variant="outline"
              className="w-full"
              disabled={!askToAdd.roomToEdit}
              onClick={askToAdd.ask}
            >
              <AgentIcon data-icon="inline-start" />
              {children}
            </Button>
          </span>
        }
      />
      <TooltipContent className="max-w-60">
        {askToAdd.roomToEdit
          ? 'Asks the agent in the dashboard editor. The change lands in your draft to keep or undo.'
          : 'Widen the window to edit the dashboard'}
      </TooltipContent>
    </Tooltip>
  )
}

interface RadioChoice<T> {
  key: string
  value: T
  label: string
  picked: boolean
  disabled?: boolean
}

interface ExploreRadioListProps<T> {
  label: string
  choices: readonly RadioChoice<T>[]
  onPick: (value: T) => void
}

function ExploreRadioList<T>({ label, choices, onPick }: ExploreRadioListProps<T>) {
  return (
    <div
      role="radiogroup"
      aria-label={label}
      className="-mx-2 flex flex-row flex-wrap gap-1 @4xl:flex-col @4xl:flex-nowrap"
    >
      {choices.map((choice) => (
        <ItemButton
          key={choice.key}
          size="row"
          selected={choice.picked}
          role="radio"
          aria-checked={choice.picked}
          disabled={choice.disabled}
          className="w-auto justify-between"
          onClick={() => onPick(choice.value)}
        >
          <span className="truncate">{choice.label}</span>
          {choice.picked && <CheckIcon className="size-3.5 shrink-0" />}
        </ItemButton>
      ))}
    </div>
  )
}

type BreakdownOption = ExploreData['breakdowns'][number]

interface BreakdownListProps {
  options: BreakdownOption[]
  breakdown: string | null
  onPick: (breakdown: string | null) => void
}

const NO_BREAKDOWN = 'None'

export function BreakdownList({ options, breakdown, onPick }: BreakdownListProps) {
  const choices: RadioChoice<string | null>[] = [
    { key: '', value: null, label: NO_BREAKDOWN, picked: breakdown === null },
    ...options.map((option) => ({
      key: option.column,
      value: option.column,
      label: humanize(option.label),
      picked: option.column === breakdown,
    })),
  ]
  return <ExploreRadioList label="Breakdown" choices={choices} onPick={onPick} />
}

interface ComparisonControlProps {
  comparison: ExploreComparison | null
  availability: ExploreComparisonAvailability
  onPick: (comparison: ExploreComparison | null) => void
  onClearBreakdown: () => void
}

export function ComparisonControl({
  comparison,
  availability,
  onPick,
  onClearBreakdown,
}: ComparisonControlProps) {
  const disabled = availability.status !== 'available'
  const disabledReason = availability.status === 'disabled' ? availability.reason : null
  const active = disabled ? null : comparison
  const choices: RadioChoice<ExploreComparison | null>[] = [
    { key: 'off', value: null, label: 'Off', picked: active === null },
    {
      key: 'previous',
      value: 'previous',
      label: comparisonLabel('previous'),
      picked: active === 'previous',
      disabled,
    },
    {
      key: 'year_ago',
      value: 'year_ago',
      label: comparisonLabel('year_ago'),
      picked: active === 'year_ago',
      disabled,
    },
  ]
  return (
    <div className="flex flex-col gap-2">
      <ExploreRadioList label="Compare" choices={choices} onPick={onPick} />
      {disabledReason === 'unbounded_period' && (
        <p className="text-muted-foreground text-xs leading-relaxed">Pick a bounded period to compare</p>
      )}
      {disabledReason === 'active_breakdown' && (
        <p className="text-muted-foreground text-xs leading-relaxed">
          Single series only —{' '}
          <Button variant="link" size="inline" onClick={onClearBreakdown}>
            Clear breakdown
          </Button>
        </p>
      )}
    </div>
  )
}

interface CalculationControlProps {
  calculation: ExploreCalculation | null
  availability: ExploreCalculationAvailability
  grain: Grain | null
  hasRawSeries: boolean
  showRawBehind: boolean
  onPick: (calculation: ExploreCalculation | null) => void
  onToggleRawBehind: (show: boolean) => void
}

function rollingChoices(
  calculation: ExploreCalculation | null,
  windows: readonly number[],
  grain: Grain | null,
): RadioChoice<ExploreCalculation | null>[] {
  if (grain === null) return []
  return windows.map((window) => ({
    key: `roll:${window}`,
    value: { kind: 'rolling', window },
    label: rollingWindowLabel(window, grain),
    picked: calculation?.kind === 'rolling' && calculation.window === window,
  }))
}

export function CalculationControl({
  calculation,
  availability,
  grain,
  hasRawSeries,
  showRawBehind,
  onPick,
  onToggleRawBehind,
}: CalculationControlProps) {
  const rollingWindows = availability.rolling.status === 'available' ? availability.rolling.windows : []
  const percentBlocked =
    availability.cumulative.status === 'disabled' && availability.cumulative.reason === 'percent_format'
  const choices: RadioChoice<ExploreCalculation | null>[] = [
    { key: 'default', value: null, label: 'Default', picked: calculation === null },
    {
      key: 'cumulative',
      value: { kind: 'cumulative' },
      label: 'Cumulative',
      picked: calculation?.kind === 'cumulative',
      disabled: availability.cumulative.status !== 'available',
    },
    ...rollingChoices(calculation, rollingWindows, grain),
  ]
  const rawToggleId = useId()
  const showRawToggle = calculation?.kind === 'rolling' && hasRawSeries
  return (
    <div className="flex flex-col gap-2">
      <ExploreRadioList label="Calculation" choices={choices} onPick={onPick} />
      {percentBlocked && (
        <p className="text-muted-foreground text-xs leading-relaxed">Disabled on percent metrics</p>
      )}
      {showRawToggle && (
        <div className="flex items-center gap-2 pt-1">
          <Checkbox
            id={rawToggleId}
            checked={showRawBehind}
            onCheckedChange={(checked) => onToggleRawBehind(checked === true)}
          />
          <Label htmlFor={rawToggleId} className="text-muted-foreground text-xs font-normal">
            Show raw behind
          </Label>
        </div>
      )}
    </div>
  )
}

type GrainChoice = (typeof GRAIN_CHOICES)[number]

interface GrainSegmentsProps {
  label: string
  value: FilterValue
  onPick: (grain: GrainChoice) => void
}

export function GrainSegments({ label, value, onPick }: GrainSegmentsProps) {
  const current = GRAIN_CHOICES.find((choice) => choice === value)
  return (
    <Tabs
      value={current ?? null}
      onValueChange={(next) => {
        const picked = GRAIN_CHOICES.find((choice) => choice === next)
        if (picked) onPick(picked)
      }}
    >
      <TabsList variant="bar" aria-label={label}>
        {GRAIN_CHOICES.map((choice) => (
          <TabsTrigger key={choice} value={choice}>
            {choice === 'auto' ? 'Auto' : GRAIN_LABELS[choice]}
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  )
}

interface NarrowingChipsProps {
  narrowings: ExploreNarrowing[]
  breakdowns: BreakdownOption[]
  onRemove: (column: string) => void
}

export function NarrowingChips({ narrowings, breakdowns, onRemove }: NarrowingChipsProps) {
  return narrowings.map((narrowing) => {
    const offered = breakdowns.find((option) => option.column === narrowing.column)
    const label = humanize(offered?.label ?? narrowing.column)
    const value = displayValue(narrowing.value)
    return (
      <FilterChip
        key={narrowing.column}
        data-slot="narrowing-chip"
        label={`${label}:`}
        value={value}
        icon={<ExploreIcon />}
        active
        aria-label={`Remove the narrowing ${label}: ${value}`}
        tooltip="Remove this narrowing"
        onClick={() => onRemove(narrowing.column)}
      >
        <XIcon className="text-muted-foreground" />
      </FilterChip>
    )
  })
}
