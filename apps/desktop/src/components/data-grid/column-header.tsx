import {
  ArrowDownIcon,
  ArrowUpIcon,
  BracesIcon,
  ChevronsUpDownIcon,
  ClockIcon,
  EyeOffIcon,
  HashIcon,
  ToggleLeftIcon,
  TypeIcon,
} from 'lucide-react'
import { CalendarIcon, FilterIcon, LineageIcon } from '~/components/icons'
import {
  createColumnHeaderStore,
  createFilterFormStore,
  FILTER_OPS,
  filterInputType,
  filterIsRange,
  filterNeedsValue,
  isFilterFormComplete,
  NO_VALUE_OPS,
  RANGE_OPS,
  type ColumnKind,
  type FilterInputType,
  type GridColumn,
} from '~/components/data-grid/column-header-store'
import { DatePicker } from '~/components/date-picker'
import { Button } from '~/components/ui/button'
import { ItemButton } from '~/components/ui/item'
import { Input } from '~/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { ColumnFilter, FilterOp, SortSpec } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import { cn } from '~/lib/cn'

export type { GridColumn }

const SYMBOLS: Partial<Record<FilterOp, string>> = { eq: '=', neq: '≠', gt: '>', gte: '≥', lt: '<', lte: '≤' }

export function filterLabel(filter: ColumnFilter, kind: ColumnKind | undefined) {
  const show = (value: unknown) => (kind === 'number' ? formatValue(Number(value)) : `“${String(value)}”`)
  if (SYMBOLS[filter.op]) return `${filter.column} ${SYMBOLS[filter.op]} ${show(filter.value)}`
  const label = (
    FILTER_OPS[kind ?? 'string'].find((o) => o.op === filter.op)?.label ?? filter.op
  ).toLowerCase()
  if (NO_VALUE_OPS.includes(filter.op)) return `${filter.column} ${label}`
  if (RANGE_OPS.includes(filter.op)) {
    return `${filter.column} ${label} ${show(filter.value)} and ${show(filter.to)}`
  }
  return `${filter.column} ${label} ${show(filter.value)}`
}

const KIND_ICONS: Record<ColumnKind, typeof HashIcon> = {
  number: HashIcon,
  string: TypeIcon,
  boolean: ToggleLeftIcon,
  date: CalendarIcon,
  timestamp: ClockIcon,
  other: BracesIcon,
}

function SortIndicator({
  sort,
  position,
}: {
  sort: SortSpec | undefined
  position: 'inline-start' | 'inline-end'
}) {
  if (!sort) {
    return (
      <ChevronsUpDownIcon
        data-icon={position}
        className="text-faint-foreground shrink-0 opacity-0 transition-opacity group-hover/button:opacity-100 group-aria-expanded/button:opacity-100"
      />
    )
  }
  if (sort.desc) return <ArrowDownIcon data-icon={position} className="text-foreground shrink-0" />
  return <ArrowUpIcon data-icon={position} className="text-foreground shrink-0" />
}

function FilterValueInput({
  inputType,
  value,
  placeholder,
  ariaLabel,
  autoFocus,
  onChange,
}: {
  inputType: FilterInputType
  value: string
  placeholder: string
  ariaLabel: string
  autoFocus?: boolean
  onChange: (value: string) => void
}) {
  if (inputType === 'date') {
    return (
      <DatePicker
        autoFocus={autoFocus}
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        onChange={onChange}
      />
    )
  }
  return (
    <Input
      autoFocus={autoFocus}
      type={inputType}
      step="any"
      value={value}
      placeholder={placeholder}
      aria-label={ariaLabel}
      onChange={(event) => onChange(event.target.value)}
    />
  )
}

function FilterForm({
  column,
  filter,
  onChange,
}: {
  column: GridColumn
  filter: ColumnFilter | undefined
  onChange: (filter: ColumnFilter | null) => void
}) {
  const ops = FILTER_OPS[column.kind]
  const store = useLocalStore(() => createFilterFormStore(column, filter))
  const state = useStore(store)
  const needsValue = filterNeedsValue(state.op)
  const isRange = filterIsRange(state.op)
  const inputType = filterInputType(column.kind)
  const complete = isFilterFormComplete(state)
  const primaryPlaceholder = isRange ? 'From' : inputType === 'date' ? 'Day' : 'Value'
  const primaryLabel = isRange ? 'From' : 'Value'

  return (
    <form
      className="flex flex-col gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        store.apply(onChange)
      }}
    >
      <Select
        items={ops.map((o) => ({ value: o.op, label: o.label }))}
        value={state.op}
        onValueChange={(next) => next && store.setOp(next as FilterOp)}
      >
        <SelectTrigger className="w-full" aria-label="Filter type">
          <SelectValue />
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false}>
          {ops.map((o) => (
            <SelectItem key={o.op} value={o.op}>
              {o.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {needsValue && (
        <div className="flex items-center gap-2">
          <FilterValueInput
            autoFocus
            inputType={inputType}
            value={state.value}
            placeholder={primaryPlaceholder}
            ariaLabel={primaryLabel}
            onChange={store.setValue}
          />
          {isRange && (
            <>
              <span className="text-muted-foreground">–</span>
              <FilterValueInput
                inputType={inputType}
                value={state.to}
                placeholder="To"
                ariaLabel="To"
                onChange={store.setTo}
              />
            </>
          )}
        </div>
      )}
      <div className="flex justify-end gap-2">
        {filter && (
          <Button type="button" variant="ghost" size="sm" onClick={() => onChange(null)}>
            Remove
          </Button>
        )}
        <Button type="submit" size="sm" disabled={!complete}>
          Apply filter
        </Button>
      </div>
    </form>
  )
}

function ColumnSortButtons({
  sort,
  onSort,
}: {
  sort: SortSpec | undefined
  onSort: (desc: boolean | null) => void
}) {
  const sortedAsc = Boolean(sort && !sort.desc)
  const sortedDesc = Boolean(sort?.desc)
  return (
    <div className="grid grid-cols-2 gap-2">
      <Button
        variant={sortedAsc ? 'secondary' : 'outline'}
        size="sm"
        onClick={() => onSort(sortedAsc ? null : false)}
      >
        <ArrowUpIcon data-icon="inline-start" />
        Ascending
      </Button>
      <Button
        variant={sortedDesc ? 'secondary' : 'outline'}
        size="sm"
        onClick={() => onSort(sortedDesc ? null : true)}
      >
        <ArrowDownIcon data-icon="inline-start" />
        Descending
      </Button>
    </div>
  )
}

function ColumnHeaderTrigger({
  column,
  sort,
  filter,
}: {
  column: GridColumn
  sort: SortSpec | undefined
  filter: ColumnFilter | undefined
}) {
  const Icon = KIND_ICONS[column.kind]
  const numeric = column.kind === 'number'
  const filterIcon = filter ? <FilterIcon className="text-link shrink-0" /> : null
  const label = (
    <>
      <Icon data-icon={numeric ? undefined : 'inline-start'} className="text-faint-foreground" />
      <span className="truncate">{column.name}</span>
    </>
  )

  return (
    <PopoverTrigger
      render={
        <Button variant="ghost" size="sm" className={cn('max-w-full justify-start', numeric && 'ms-auto')} />
      }
    >
      {numeric ? (
        <>
          <SortIndicator sort={sort} position="inline-start" />
          {filterIcon}
          {label}
        </>
      ) : (
        <>
          {label}
          {filterIcon}
          <SortIndicator sort={sort} position="inline-end" />
        </>
      )}
    </PopoverTrigger>
  )
}

export function ColumnHeader({
  column,
  sort,
  filter,
  canFilter,
  onSort,
  onFilter,
  onHide,
  onLineage,
}: {
  column: GridColumn
  sort: SortSpec | undefined
  filter: ColumnFilter | undefined
  canFilter: boolean
  onSort: (desc: boolean | null) => void
  onFilter: (filter: ColumnFilter | null) => void
  onHide: () => void
  onLineage?: () => void
}) {
  const store = useLocalStore(createColumnHeaderStore)
  const open = useStore(store)

  return (
    <Popover open={open} onOpenChange={store.setOpen}>
      <ColumnHeaderTrigger column={column} sort={sort} filter={filter} />
      <PopoverContent variant="list" align="start" className="divide-divider w-64 divide-y">
        <div className="flex flex-col gap-3 p-3">
          <div className="flex items-baseline justify-between gap-2">
            <span className="truncate font-medium">{column.name}</span>
            <span className="text-muted-foreground shrink-0 font-mono text-2xs">{column.type}</span>
          </div>
          <ColumnSortButtons sort={sort} onSort={(desc) => store.runAndClose(onSort, desc)} />
        </div>
        {canFilter && (
          <div className="p-3">
            <FilterForm
              column={column}
              filter={filter}
              onChange={(next) => store.runAndClose(onFilter, next)}
            />
          </div>
        )}
        <div className="flex flex-col gap-0.5 p-1">
          {onLineage && (
            <ItemButton size="row" onClick={() => store.runAndClose(onLineage, undefined)}>
              <LineageIcon className="text-muted-foreground size-3.5 shrink-0" />
              View lineage
            </ItemButton>
          )}
          <ItemButton size="row" onClick={() => store.runAndClose(onHide, undefined)}>
            <EyeOffIcon className="text-muted-foreground size-3.5 shrink-0" />
            Hide column
          </ItemButton>
        </div>
      </PopoverContent>
    </Popover>
  )
}
