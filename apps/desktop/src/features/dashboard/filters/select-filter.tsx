import type { ClipboardEvent } from 'react'
import { CheckIcon, SearchIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { FilterChip } from '~/components/ui/filter-chip'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { ItemButton } from '~/components/ui/item'
import { MENU_SEPARATOR } from '~/components/ui/menu-item'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { Skeleton } from '~/components/ui/skeleton'
import { Tabs, TabsList, TabsTrigger } from '~/components/ui/tabs'
import { toast } from '~/components/ui/toast'
import { createSelectFilterStore } from '~/features/dashboard/filters/dashboard-filters-store'
import { FilterClearButton } from '~/features/dashboard/filters/filter-controls'
import {
  encodeSelectValue,
  selectSummary,
  selectValueParts,
  type SelectFilterMode,
} from '~/features/dashboard/filters/filter-reading'
import {
  applyPastedOptions,
  filterSelectOptions,
  MAX_SELECT_VALUES,
  selectAllMatching,
  selectOptionKey,
  unselectedMatchCount,
  type PartitionedOptions,
  type SelectOption,
} from '~/features/dashboard/filters/select-filter-logic'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { DashboardFilter, FilterOptions, FilterValue, SelectItemValue } from '~/lib/engine'
import { cn } from '~/lib/cn'

interface SelectOptionRowProps {
  option: SelectOption
  checked: boolean
  multiple: boolean
  onToggle: (value: SelectItemValue) => void
  onOnly: (value: SelectItemValue) => void
}

function SelectOptionRow({ option, checked, multiple, onToggle, onOnly }: SelectOptionRowProps) {
  const showOnly = multiple && !option.outsideFilter
  return (
    <ItemButton
      size="row"
      role="option"
      aria-selected={checked}
      className={cn('shrink-0', showOnly && 'pr-12')}
      onClick={() => onToggle(option.value)}
      trailing={
        showOnly && (
          <Button type="button" variant="ghost" size="xs" onClick={() => onOnly(option.value)}>
            Only
          </Button>
        )
      }
    >
      <span
        className={cn(
          'flex size-3.5 shrink-0 items-center justify-center border',
          multiple ? 'rounded' : 'rounded-full',
          checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground',
        )}
      >
        {checked && <CheckIcon className="size-3" />}
      </span>
      <span className={cn('min-w-0 truncate', option.value === null && 'text-muted-foreground')}>
        {option.label}
      </span>
      {option.outsideFilter && (
        <span className="text-muted-foreground ml-auto shrink-0 text-xs">(outside filter)</span>
      )}
    </ItemButton>
  )
}

const OPTION_SKELETON_WIDTHS = ['w-32', 'w-24', 'w-36', 'w-28']

interface SelectOptionListProps {
  partitioned: PartitionedOptions
  selected: readonly SelectItemValue[]
  multiple: boolean
  loading: boolean
  error: string | null | undefined
  onToggle: (value: SelectItemValue) => void
  onOnly: (value: SelectItemValue) => void
}

function SelectOptionList({
  partitioned,
  selected,
  multiple,
  loading,
  error,
  onToggle,
  onOnly,
}: SelectOptionListProps) {
  const showDivider = partitioned.pinned.length > 0 && partitioned.rest.length > 0
  const empty = !loading && !error && partitioned.all.length === 0
  return (
    <div
      className="flex max-h-64 flex-col gap-0.5 overflow-y-auto p-1"
      role="listbox"
      aria-multiselectable={multiple}
      aria-busy={loading || undefined}
    >
      {loading &&
        OPTION_SKELETON_WIDTHS.map((width) => (
          <div key={width} className="flex h-7 shrink-0 items-center gap-2 px-2">
            <Skeleton className="size-3.5 rounded-xs" />
            <Skeleton className={cn('h-3 rounded-xs', width)} />
          </div>
        ))}
      {error && <p className="text-destructive-foreground p-2 text-xs">{error}</p>}
      {empty && (
        <Empty size="sm">
          <EmptyHeader>
            <EmptyMedia variant="icon">
              <SearchIcon />
            </EmptyMedia>
            <EmptyTitle>No matches</EmptyTitle>
          </EmptyHeader>
        </Empty>
      )}
      {partitioned.pinned.map((option) => (
        <SelectOptionRow
          key={selectOptionKey(option.value)}
          option={option}
          checked={selected.includes(option.value)}
          multiple={multiple}
          onToggle={onToggle}
          onOnly={onOnly}
        />
      ))}
      {showDivider && <div aria-hidden className={cn(MENU_SEPARATOR, 'shrink-0')} />}
      {partitioned.rest.map((option) => (
        <SelectOptionRow
          key={selectOptionKey(option.value)}
          option={option}
          checked={selected.includes(option.value)}
          multiple={multiple}
          onToggle={onToggle}
          onOnly={onOnly}
        />
      ))}
    </div>
  )
}

interface SelectModeHeaderProps {
  mode: SelectFilterMode
  onModeChange: (next: SelectFilterMode) => void
}

function SelectModeHeader({ mode, onModeChange }: SelectModeHeaderProps) {
  return (
    <div className="border-divider border-b px-2 py-1.5">
      <Tabs
        value={mode}
        onValueChange={(next) => {
          if (next === 'include' || next === 'exclude') onModeChange(next)
        }}
      >
        <TabsList variant="bar" size="sm" aria-label="Filter mode" className="w-full">
          <TabsTrigger value="include" className="flex-1 justify-center">
            Include
          </TabsTrigger>
          <TabsTrigger value="exclude" className="flex-1 justify-center">
            Exclude
          </TabsTrigger>
        </TabsList>
      </Tabs>
    </div>
  )
}

interface SelectFilterFooterProps {
  mode: SelectFilterMode
  selectedCount: number
  matchingCount: number
  canSelectMatching: boolean
  onSelectMatching: () => void
  onClear: () => void
}

function SelectFilterFooter({
  mode,
  selectedCount,
  matchingCount,
  canSelectMatching,
  onSelectMatching,
  onClear,
}: SelectFilterFooterProps) {
  if (selectedCount === 0 && !canSelectMatching) return null
  const matchVerb = mode === 'exclude' ? 'Exclude all matching' : 'Select all matching'
  const countVerb = mode === 'exclude' ? 'excluded' : 'selected'
  return (
    <div className="border-divider flex flex-wrap items-center justify-between gap-1 border-t px-2 py-1">
      {canSelectMatching ? (
        <Button variant="ghost" size="sm" onClick={onSelectMatching}>
          {matchVerb} ({matchingCount})
        </Button>
      ) : (
        <span className="text-muted-foreground self-center px-1 text-xs">
          {selectedCount} {countVerb}
        </span>
      )}
      {selectedCount > 0 && (
        <Button variant="ghost" size="sm" onClick={onClear}>
          Clear
        </Button>
      )}
    </div>
  )
}

function toggleSelectValue(
  option: SelectItemValue,
  selected: readonly SelectItemValue[],
  mode: SelectFilterMode,
  multiple: boolean,
): FilterValue {
  if (!multiple) {
    return selected[0] === option ? null : encodeSelectValue(mode, [option], false)
  }
  const next = selected.includes(option) ? selected.filter((item) => item !== option) : [...selected, option]
  return encodeSelectValue(mode, next, true)
}

function canOfferSelectMatching(
  multiple: boolean,
  search: string,
  selected: readonly SelectItemValue[],
  matching: readonly SelectOption[],
): boolean {
  return (
    multiple &&
    search.trim().length > 0 &&
    selected.length < MAX_SELECT_VALUES &&
    unselectedMatchCount(matching, selected) > 0
  )
}

function isOptionsReady(options: FilterOptions[string] | undefined, loading: boolean): boolean {
  return !loading && options !== undefined && options.error === null
}

function visibleSelectOptions(
  options: FilterOptions[string] | undefined,
  supportsConditions: boolean,
): SelectOption[] {
  const raw = options?.options ?? []
  return supportsConditions ? raw : raw.filter((option) => option.value !== null)
}

interface SelectFilterProps {
  filter: DashboardFilter
  value: FilterValue
  options: FilterOptions[string] | undefined
  loading: boolean
  supportsConditions?: boolean
  onChange: (value: FilterValue) => void
  onClear?: () => void
}

export function SelectFilter({
  filter,
  value,
  options,
  loading,
  supportsConditions = false,
  onChange,
  onClear,
}: SelectFilterProps) {
  const selectStore = useLocalStore(createSelectFilterStore)
  const { open, search, pinned, pendingMode } = useStore(selectStore)
  const multiple = Boolean(filter.multiple)
  const { mode: valueMode, values: selected } = selectValueParts(value)
  const mode: SelectFilterMode = supportsConditions ? (pendingMode ?? valueMode) : 'include'
  const available = visibleSelectOptions(options, supportsConditions)
  const partitioned = filterSelectOptions(available, search, {
    multiple,
    pinned,
    selected,
    optionsReady: isOptionsReady(options, loading),
  })
  const summary = selectSummary(value, options)
  const canSelectMatching = canOfferSelectMatching(multiple, search, selected, partitioned.all)

  const switchMode = (nextMode: SelectFilterMode) => {
    if (nextMode === mode) return
    selectStore.setMode(selected.length > 0 ? null : nextMode)
    if (selected.length > 0) onChange(encodeSelectValue(nextMode, selected, multiple))
  }

  const toggle = (option: SelectItemValue) => {
    onChange(toggleSelectValue(option, selected, mode, multiple))
    if (!multiple) selectStore.close()
  }

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    if (!multiple) return
    const pasted = applyPastedOptions(event.clipboardData.getData('text'), available, selected, mode)
    if (pasted === null) return
    event.preventDefault()
    if (pasted.matchedCount > 0) onChange(encodeSelectValue(mode, pasted.next, true))
    selectStore.setSearch('')
    toast({ title: pasted.summary, type: pasted.matchedCount > 0 ? 'success' : 'info' })
  }

  return (
    <span className="relative inline-flex">
      <Popover
        open={open}
        onOpenChange={(next) => selectStore.setOpen(next, selected)}
        onOpenChangeComplete={(next) => {
          if (!next) selectStore.resetClosed()
        }}
      >
        <PopoverTrigger
          render={
            <FilterChip
              label={filter.label}
              value={selected.length > 0 ? summary : undefined}
              active={selected.length > 0}
              trailing={onClear ? 'clear-slot' : 'chevron'}
            />
          }
        />
        <PopoverContent variant="list" align="start" className="w-64">
          {supportsConditions && <SelectModeHeader mode={mode} onModeChange={switchMode} />}
          <InputGroup variant="flush" className="h-9 px-1">
            <InputGroupAddon>
              <SearchIcon />
            </InputGroupAddon>
            <InputGroupInput
              placeholder={`Search ${filter.label.toLowerCase()}…`}
              value={search}
              onChange={(event) => selectStore.setSearch(event.target.value)}
              onPaste={onPaste}
              onKeyDown={(event) => {
                const first = partitioned.all[0]
                if (event.key === 'Enter' && first) {
                  event.preventDefault()
                  toggle(first.value)
                }
              }}
            />
          </InputGroup>
          <SelectOptionList
            partitioned={partitioned}
            selected={selected}
            multiple={multiple}
            loading={loading}
            error={options?.error}
            onToggle={toggle}
            onOnly={(option) => onChange(encodeSelectValue(mode, [option], true))}
          />
          <SelectFilterFooter
            mode={mode}
            selectedCount={selected.length}
            matchingCount={partitioned.all.length}
            canSelectMatching={canSelectMatching}
            onSelectMatching={() =>
              onChange(encodeSelectValue(mode, selectAllMatching(selected, partitioned.all), true))
            }
            onClear={() => {
              selectStore.setMode(null)
              onChange(null)
            }}
          />
        </PopoverContent>
      </Popover>
      {onClear && <FilterClearButton label={filter.label} onClear={onClear} />}
    </span>
  )
}
