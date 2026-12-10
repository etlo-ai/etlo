import { HashIcon, SearchIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { FilterChip } from '~/components/ui/filter-chip'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import {
  createConditionFilterStore,
  evaluateConditionDraft,
  isUnaryOp,
  NUMBER_OPERATOR_ITEMS,
  TEXT_OPERATOR_ITEMS,
  type ConditionFilterState,
} from '~/features/dashboard/filters/condition-filter-store'
import { FilterClearButton } from '~/features/dashboard/filters/filter-controls'
import { filterReading } from '~/features/dashboard/filters/filter-reading'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { DashboardFilter, FilterOperator, FilterValue } from '~/lib/engine'

interface ConditionFilterProps {
  filter: DashboardFilter
  value: FilterValue
  onChange: (value: FilterValue) => void
  onClear?: () => void
}

function operatorHint(op: FilterOperator): string | null {
  if (op === 'between') return 'Inclusive range'
  if (op === 'contains' || op === 'does_not_contain' || op === 'starts_with') return 'Case-insensitive'
  return null
}

function ConditionValueInputs({
  filter,
  state,
  invalid,
  onText,
  onMin,
  onMax,
}: {
  filter: DashboardFilter
  state: ConditionFilterState
  invalid: boolean
  onText: (value: string) => void
  onMin: (value: string) => void
  onMax: (value: string) => void
}) {
  if (isUnaryOp(state.op)) return null
  if (state.op === 'between') {
    return (
      <div className="flex items-center gap-2">
        <InputGroup size="sm">
          <InputGroupAddon>
            <HashIcon className="text-faint-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            autoFocus
            size="sm"
            inputMode="decimal"
            aria-label="Minimum"
            aria-invalid={invalid || undefined}
            placeholder="Min"
            className="tabular-nums"
            value={state.min}
            onChange={(event) => onMin(event.target.value)}
          />
        </InputGroup>
        <InputGroup size="sm">
          <InputGroupAddon>
            <HashIcon className="text-faint-foreground" />
          </InputGroupAddon>
          <InputGroupInput
            size="sm"
            inputMode="decimal"
            aria-label="Maximum"
            aria-invalid={invalid || undefined}
            placeholder="Max"
            className="tabular-nums"
            value={state.max}
            onChange={(event) => onMax(event.target.value)}
          />
        </InputGroup>
      </div>
    )
  }
  const isNumber = filter.type === 'number'
  return (
    <InputGroup size="sm">
      <InputGroupAddon>
        {isNumber ? (
          <HashIcon className="text-faint-foreground" />
        ) : (
          <SearchIcon className="text-faint-foreground" />
        )}
      </InputGroupAddon>
      <InputGroupInput
        autoFocus
        size="sm"
        inputMode={isNumber ? 'decimal' : undefined}
        aria-label={filter.label}
        aria-invalid={invalid || undefined}
        placeholder={isNumber ? 'Value' : `Filter ${filter.label.toLowerCase()}…`}
        className={isNumber ? 'tabular-nums' : undefined}
        value={state.text}
        onChange={(event) => onText(event.target.value)}
      />
    </InputGroup>
  )
}

function ConditionFilterFooter({
  op,
  canClear,
  canApply,
  onClear,
}: {
  op: FilterOperator
  canClear: boolean
  canApply: boolean
  onClear: () => void
}) {
  const unary = isUnaryOp(op)
  if (!canClear && unary) return null
  return (
    <div className="border-divider flex items-center justify-between gap-2 border-t px-3 py-2">
      {canClear ? (
        <Button type="button" variant="ghost" size="sm" onClick={onClear}>
          Clear
        </Button>
      ) : (
        <span className="text-faint-foreground text-xs">{operatorHint(op)}</span>
      )}
      {!unary && (
        <Button type="submit" size="sm" disabled={!canApply}>
          Apply
        </Button>
      )}
    </div>
  )
}

export function ConditionFilter({ filter, value, onChange, onClear }: ConditionFilterProps) {
  const isNumber = filter.type === 'number'
  const filterKind: 'text' | 'number' = isNumber ? 'number' : 'text'
  const operators = isNumber ? NUMBER_OPERATOR_ITEMS : TEXT_OPERATOR_ITEMS
  const store = useLocalStore(() => createConditionFilterStore(filter, value))
  const state = useStore(store)
  const reading = filterReading({
    filter,
    value,
    labels: undefined,
    resolvedGrain: null,
    problem: null,
  })
  const evaluated = evaluateConditionDraft(filterKind, state)
  const items = operators.map((item) => ({ value: item.op, label: item.label }))
  const canClear = onClear !== undefined || value !== null
  const error = evaluated.ok ? null : evaluated.error

  const handleOpChange = (next: string | null) => {
    if (!next) return
    const op = next as FilterOperator
    store.setOp(op)
    if (isUnaryOp(op)) {
      onChange({ op })
      store.close()
    }
  }

  const handleClear = () => {
    if (onClear) onClear()
    else onChange(null)
    store.close()
  }

  return (
    <span className="relative inline-flex">
      <Popover open={state.open} onOpenChange={(next) => store.setOpen(next, filter, value)}>
        <PopoverTrigger
          render={
            <FilterChip
              label={filter.label}
              value={reading.text}
              active={reading.active}
              icon={isNumber ? <HashIcon /> : <SearchIcon />}
              trailing={onClear ? 'clear-slot' : 'chevron'}
            />
          }
        />
        <PopoverContent variant="list" align="start" className="w-64">
          <form
            className="flex flex-col"
            onSubmit={(event) => {
              event.preventDefault()
              if (!evaluated.ok) return
              onChange(evaluated.value)
              store.close()
            }}
          >
            <div className="border-divider flex items-center justify-between gap-2 border-b px-3 py-2">
              <span className="text-muted-foreground truncate text-xs font-medium">{filter.label}</span>
              <Select items={items} value={state.op} onValueChange={handleOpChange}>
                <SelectTrigger size="sm" aria-label="Operator">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end" alignItemWithTrigger={false} className="w-40">
                  {operators.map((item) => (
                    <SelectItem key={item.op} value={item.op}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {!isUnaryOp(state.op) && (
              <div className="flex flex-col gap-2 p-3">
                <ConditionValueInputs
                  filter={filter}
                  state={state}
                  invalid={error !== null}
                  onText={store.setText}
                  onMin={store.setMin}
                  onMax={store.setMax}
                />
                {error !== null && <p className="text-destructive-foreground text-xs">{error}</p>}
              </div>
            )}
            <ConditionFilterFooter
              op={state.op}
              canClear={canClear}
              canApply={evaluated.ok}
              onClear={handleClear}
            />
          </form>
        </PopoverContent>
      </Popover>
      {onClear && <FilterClearButton label={filter.label} onClear={onClear} />}
    </span>
  )
}
