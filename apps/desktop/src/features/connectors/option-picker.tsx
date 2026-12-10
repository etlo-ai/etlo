import type { ReactNode } from 'react'
import { GlobeIcon, LockIcon, PlusIcon, SearchIcon } from 'lucide-react'
import { WarningIcon } from '~/components/icons'
import { cn } from '~/lib/cn'
import { TrustScreen } from '~/components/trust-screen'
import { Alert, AlertDescription, AlertTitle } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Field, FieldDescription, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { RadioGroup, RadioGroupItem } from '~/components/ui/radio-group'
import { Skeleton } from '~/components/ui/skeleton'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { ALL, emptyOptions, type OptionsLoad, type Selection } from './field-options'
import { OptionalBadge, ProblemNote } from './field-status'
import { createOptionSearch, filterOptions } from './option-search-store'
import type { ConfigField } from './setup-progress'
import type { FieldOptions, PickerOptions } from './use-field-options'
import { ItemButton, ItemLabel } from '~/components/ui/item'
import { formatValue } from '~/lib/format'

type Option = Extract<OptionsLoad, { status: 'loaded' }>['options'][number]

interface PickerState extends PickerOptions {
  onConfirmHosts: (hosts: string[]) => void
}

type PickerFieldDef = Pick<ConfigField, 'key' | 'label' | 'type' | 'required' | 'description' | 'placeholder'>

interface ListPickerProps extends PickerState {
  field: PickerFieldDef
  value: Selection
  allowAll: boolean
  onChange: (value: Selection) => void
}

interface ChoicePickerProps extends PickerState {
  field: PickerFieldDef
  inputId: string
  value: string
  onChange: (value: string) => void
}

const waiting = (state: PickerState) => state.locked || (state.loading && !state.load)

function waitingKind(state: PickerState) {
  if (!waiting(state)) return undefined
  return state.locked ? 'locked' : 'loading'
}

const ready = (state: PickerState) => !waiting(state) && state.load?.status !== 'unconfirmed'

const optionsOf = (load: OptionsLoad | undefined) => (load?.status === 'loaded' ? load.options : [])

function LockedNote() {
  return (
    <>
      <LockIcon className="size-3 shrink-0" />
      Loads once the settings above are filled in.
    </>
  )
}

function Waiting(state: PickerState) {
  if (waiting(state)) {
    if (!state.locked) return <Skeleton aria-label="Loading the options" className="h-7.5 rounded-md" />
    return (
      <FieldDescription className="flex items-center gap-1.5">
        <LockedNote />
      </FieldDescription>
    )
  }
  if (state.load?.status === 'unconfirmed') {
    return <ConfirmHosts hosts={state.load.hosts} loads="options" onConfirm={state.onConfirmHosts} />
  }
  return null
}

export function ConfirmHosts({
  hosts,
  loads,
  onConfirm,
}: {
  hosts: string[]
  loads: 'options' | 'tables' | 'streams'
  onConfirm: (hosts: string[]) => void
}) {
  return (
    <Alert variant="muted">
      <GlobeIcon />
      <AlertTitle>The {loads} load from</AlertTitle>
      <AlertDescription className="flex flex-col gap-2 pt-1">
        <TrustScreen kind="confirm-host" />
        <ul className="text-foreground flex flex-col gap-0.5 font-mono">
          {hosts.map((host) => (
            <li key={host}>{host}</li>
          ))}
        </ul>
        <span>Your credentials go here. Confirm only if it's yours.</span>
        <Button type="button" variant="outline" className="w-fit" onClick={() => onConfirm(hosts)}>
          Confirm and load
        </Button>
      </AlertDescription>
    </Alert>
  )
}

function LoadNote({ load, error, noun }: Pick<PickerState, 'load' | 'error'> & { noun: string }) {
  if (error) return <ProblemNote problem={error} />
  if (emptyOptions(load)) {
    return (
      <FieldDescription className="flex items-center gap-1">
        <WarningIcon className="size-3 shrink-0" />
        Your credential can't see any {noun}. Check what it has access to, or type one by name.
      </FieldDescription>
    )
  }
  if (load?.status === 'loaded' && !load.complete) {
    return (
      <FieldDescription>
        Showing the first {formatValue(load.options.length)}; type a name to add another.
      </FieldDescription>
    )
  }
  return null
}

function OptionList({
  label,
  options,
  choice,
  onToggle,
  onAdd,
  leading,
  waiting,
}: {
  label: string
  options: Option[]
  choice: Choice
  onToggle: (value: string) => void
  onAdd?: (value: string) => void
  leading?: ReactNode
  waiting?: 'locked' | 'loading'
}) {
  const searchStore = useLocalStore(createOptionSearch)
  const search = useStore(searchStore)
  const { typed, shown, addable } = filterOptions(options, search, onAdd !== undefined)
  const rows = shown.map((option) => (
    <OptionRow key={option.value} option={option} choice={choice} onToggle={onToggle} />
  ))
  return (
    <div
      className={cn('border-border flex flex-col rounded-md border', waiting && 'opacity-50')}
      inert={waiting !== undefined}
    >
      <InputGroup variant="flush">
        <InputGroupAddon>
          <SearchIcon />
        </InputGroupAddon>
        <InputGroupInput
          aria-label={`Search ${label}`}
          placeholder={onAdd ? 'Search, or type a name to add…' : `Search ${label}…`}
          spellCheck={false}
          value={search}
          onChange={(event) => searchStore.edit(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== 'Enter') return
            event.preventDefault()
            searchStore.submit(options, { onToggle, onAdd })
          }}
        />
      </InputGroup>
      <div className="flex max-h-56 flex-col gap-0.5 overflow-y-auto p-1">
        {typed === '' && leading}
        {waiting === 'locked' && (
          <p className="text-muted-foreground flex h-7 shrink-0 items-center gap-1.5 px-2 text-xs">
            <LockedNote />
          </p>
        )}
        {waiting === 'loading' && (
          <div aria-label="Loading the options" className="flex shrink-0 flex-col gap-0.5">
            <Skeleton className="h-7 rounded-sm" />
            <Skeleton className="h-7 rounded-sm" />
            <Skeleton className="h-7 rounded-sm" />
          </div>
        )}
        {choice.multiple ? (
          <div role="group" aria-label={label} className="flex flex-col gap-0.5">
            {rows}
          </div>
        ) : (
          <RadioGroup
            aria-label={label}
            className="flex flex-col gap-0.5"
            value={choice.value}
            onValueChange={(value) => onToggle(value as string)}
          >
            {rows}
          </RadioGroup>
        )}
        {addable && onAdd && (
          <ItemButton size="row" className="shrink-0" onClick={() => searchStore.addTyped(onAdd)}>
            <PlusIcon className="size-3.5 shrink-0" />
            <span className="truncate">Add “{typed}”</span>
          </ItemButton>
        )}
        {typed !== '' && shown.length === 0 && !addable && (
          <p className="text-muted-foreground flex h-7 shrink-0 items-center px-2 text-xs">No matches</p>
        )}
      </div>
    </div>
  )
}

type Choice = { multiple: true; checked: (value: string) => boolean } | { multiple: false; value: string }

function OptionRow({
  option,
  choice,
  onToggle,
}: {
  option: Option
  choice: Choice
  onToggle: (value: string) => void
}) {
  return (
    <ItemLabel size="row" className="shrink-0">
      {choice.multiple ? (
        <Checkbox checked={choice.checked(option.value)} onCheckedChange={() => onToggle(option.value)} />
      ) : (
        <RadioGroupItem value={option.value} />
      )}
      <span className="truncate">{option.label}</span>
      {option.label !== option.value && (
        <span className="text-muted-foreground truncate font-mono text-2xs">{option.value}</span>
      )}
    </ItemLabel>
  )
}

function AllRow({ noun, checked, onSelect }: { noun: string; checked: boolean; onSelect: () => void }) {
  return (
    <ItemLabel size="row" className="shrink-0">
      <Checkbox checked={checked} onCheckedChange={onSelect} />
      <span className="truncate font-medium">All {noun}</span>
      <span className="text-muted-foreground truncate">including ones added later</span>
    </ItemLabel>
  )
}

function ListPicker({ field, value, allowAll, onChange, ...state }: ListPickerProps) {
  if (state.load?.status === 'unconfirmed') {
    return <ConfirmHosts hosts={state.load.hosts} loads="options" onConfirm={state.onConfirmHosts} />
  }
  const selected = Array.isArray(value) ? value : []
  const all = allowAll && !Array.isArray(value)
  const options = optionsOf(state.load)
  const typed = selected.filter((chosen) => !options.some((option) => option.value === chosen))
  const listed = [...typed.map((chosen) => ({ value: chosen, label: chosen })), ...options]
  const toggle = (option: string) => {
    const chosen = selected.includes(option)
    onChange(chosen ? selected.filter((v) => v !== option) : [...selected, option])
  }
  const add = (option: string) => onChange(selected.includes(option) ? selected : [...selected, option])
  const noun = field.label.toLowerCase()
  return (
    <div className="flex flex-col gap-2">
      <OptionList
        label={noun}
        options={listed}
        choice={{ multiple: true, checked: (option) => selected.includes(option) }}
        onToggle={toggle}
        onAdd={add}
        leading={allowAll ? <AllRow noun={noun} checked={all} onSelect={() => onChange(ALL)} /> : undefined}
        waiting={waitingKind(state)}
      />
      <LoadNote load={state.load} error={state.error} noun={noun} />
    </div>
  )
}

function ChoicePicker({ field, inputId, value, onChange, ...state }: ChoicePickerProps) {
  if (!ready(state)) return <Waiting {...state} />
  const options = optionsOf(state.load)
  const noun = field.label.toLowerCase()
  if (options.length === 0) {
    return (
      <div className="flex flex-col gap-2">
        <Input
          id={inputId}
          spellCheck={false}
          placeholder={field.placeholder}
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        <LoadNote load={state.load} error={state.error} noun={noun} />
      </div>
    )
  }
  return (
    <div className="flex flex-col gap-2">
      <OptionList label={noun} options={options} choice={{ multiple: false, value }} onToggle={onChange} />
      <LoadNote load={state.load} error={state.error} noun={noun} />
    </div>
  )
}

interface PickerFieldProps {
  field: PickerFieldDef
  optionKey?: string
  inputId?: string
  allowAll?: boolean
  options: FieldOptions
  labelled: boolean
  selection: Selection
  onSelect: (value: Selection) => void
  choice: string
  onChoose: (value: string) => void
  onConfirmHosts: (hosts: string[]) => void
}

export function PickerField(props: PickerFieldProps) {
  const { field, options, labelled, allowAll = true } = props
  const optionKey = props.optionKey ?? field.key
  const inputId = props.inputId ?? `config-${field.key}`
  const only = options.collapsed(optionKey)
  if (only) {
    return (
      <p className="text-xs">
        {labelled && <span className="font-medium">{field.label}: </span>}
        {only.label}
      </p>
    )
  }
  const state = { ...options.picker(optionKey), onConfirmHosts: props.onConfirmHosts }
  const picker =
    field.type === 'list' ? (
      <ListPicker
        field={field}
        value={props.selection}
        allowAll={allowAll}
        onChange={props.onSelect}
        {...state}
      />
    ) : (
      <ChoicePicker
        field={field}
        inputId={inputId}
        value={props.choice}
        onChange={props.onChoose}
        {...state}
      />
    )
  if (!labelled) return picker
  return (
    <Field>
      <FieldLabel htmlFor={inputId}>
        {field.label}
        {!field.required && <OptionalBadge />}
      </FieldLabel>
      {picker}
      {field.description && <FieldDescription>{field.description}</FieldDescription>}
    </Field>
  )
}
