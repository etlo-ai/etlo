import { useId, type ReactNode } from 'react'
import { cn } from '~/lib/cn'
import { ChevronDownIcon, LockIcon, SearchIcon } from 'lucide-react'
import { InfoIcon } from '~/components/icons'
import { GroupLabel } from '~/components/group-label'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { Checkbox } from '~/components/ui/checkbox'
import { Empty, EmptyDescription } from '~/components/ui/empty'
import { FieldDescription, FieldError } from '~/components/ui/field'
import { FOCUS_RING } from '~/components/ui/focus'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'
import { ItemLabel } from '~/components/ui/item'
import { Label } from '~/components/ui/label'
import { Popover, PopoverContent, PopoverTrigger } from '~/components/ui/popover'
import { RadioGroup, RadioGroupItem } from '~/components/ui/radio-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { ConfirmHosts } from '~/features/connectors/option-picker'
import { createTextStore } from '~/lib/store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { SnapshotDays } from '@etlo/connector-sdk/snapshot-days'
import type { DatabaseTable } from '~/lib/engine'
import {
  cursorChoice,
  pickedLabel,
  rowsLabel,
  shownTables,
  sizeLabel,
  snapshotDayChoices,
  snapshotDaysOf,
  tableName,
  tableReadLabel,
  tableSettingsShown,
  toggledTable,
  type ChangesRead,
  type Cursors,
  type SnapshotDaysByTable,
  type TablesLoad,
} from '../tables/table-picker'

interface DatabaseTablesProps {
  load: TablesLoad
  picked: readonly string[]
  cursors: Cursors
  changes: ChangesRead
  snapshotDays: SnapshotDaysByTable
  onChange: (picked: string[]) => void
  onCursorChange: (table: string, cursor: string | null) => void
  onSnapshotDaysChange: (table: string, days: SnapshotDays) => void
  onConfirmHosts: (hosts: string[]) => void
}

const ROW = 'flex h-8 shrink-0 items-center gap-2 rounded-md pr-1 pl-2 text-xs hover:bg-subtle'

const SNAPSHOT = ''

function Waiting({ load, onConfirmHosts }: Pick<DatabaseTablesProps, 'load' | 'onConfirmHosts'>) {
  if (load.status === 'unconfirmed') {
    return <ConfirmHosts hosts={load.hosts} loads="tables" onConfirm={onConfirmHosts} />
  }
  if (load.status === 'failed' || load.status === 'refused') return <FieldError>{load.message}</FieldError>
  return (
    <Empty variant="dashed" size="sm" className="h-24 flex-row">
      <EmptyDescription className="flex items-center gap-1.5 text-xs">
        {load.status === 'locked' ? (
          <>
            <LockIcon className="size-3 shrink-0" />
            Fill in the connection to list tables.
          </>
        ) : (
          <>
            <Spinner className="size-3 shrink-0" />
            Listing tables…
          </>
        )}
      </EmptyDescription>
    </Empty>
  )
}

function WithReason({ reason, children }: { reason: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger
        className={cn(
          'text-muted-foreground flex shrink-0 cursor-default items-center gap-1 rounded-sm px-2',
          FOCUS_RING,
        )}
      >
        {children}
        <InfoIcon className="size-3" />
      </TooltipTrigger>
      <TooltipContent className="max-w-72">{reason}</TooltipContent>
    </Tooltip>
  )
}

interface TableReadProps {
  table: DatabaseTable
  cursor: string | null
  changes: ChangesRead
  days: SnapshotDays | null
  onCursorChange: (cursor: string | null) => void
  onSnapshotDaysChange: (days: SnapshotDays) => void
}

function TableRead({ table, cursor, changes, days, onCursorChange, onSnapshotDaysChange }: TableReadProps) {
  const choice = cursorChoice(table, changes)
  const label = tableReadLabel(choice, cursor)
  if (choice.kind === 'read whole') return <WithReason reason={choice.reason}>{label}</WithReason>
  if (choice.kind === 'followed' && days === null) return null
  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="shrink-0"
            aria-label={`How ${tableName(table)} is read: ${label}`}
          />
        }
      >
        {label}
        <ChevronDownIcon data-icon="inline-end" />
      </PopoverTrigger>
      <PopoverContent
        variant="list"
        align="end"
        className="divide-divider max-h-(--available-height) w-80 divide-y overflow-y-auto"
      >
        {choice.kind === 'candidates' && (
          <div className="p-1.5">
            <CursorChoices table={table} columns={choice.columns} cursor={cursor} onChange={onCursorChange} />
          </div>
        )}
        {days !== null && <ScheduledSnapshot table={table} days={days} onChange={onSnapshotDaysChange} />}
      </PopoverContent>
    </Popover>
  )
}

function ReadOption({ value, title, about }: { value: string; title: ReactNode; about: string }) {
  const id = useId()
  return (
    <ItemLabel htmlFor={id} size="sm" className="items-start text-xs">
      <RadioGroupItem id={id} value={value} />
      <span className="flex min-w-0 flex-col gap-0.5">
        <span className="font-medium">{title}</span>
        <span className="text-muted-foreground">{about}</span>
      </span>
    </ItemLabel>
  )
}

function CursorChoices({
  table,
  columns,
  cursor,
  onChange,
}: {
  table: DatabaseTable
  columns: string[]
  cursor: string | null
  onChange: (cursor: string | null) => void
}) {
  return (
    <RadioGroup
      aria-label={`Cursor column of ${tableName(table)}`}
      className="flex flex-col gap-0.5"
      value={cursor ?? SNAPSHOT}
      onValueChange={(value) => onChange(value === SNAPSHOT ? null : String(value))}
    >
      <ReadOption value={SNAPSHOT} title="Snapshot" about="Every row, on every sync." />
      {columns.map((column) => (
        <ReadOption
          key={column}
          value={column}
          title={
            <>
              Incremental by <code className="font-mono">{column}</code>
            </>
          }
          about={`New and changed rows. Every write must set ${column}.`}
        />
      ))}
    </RadioGroup>
  )
}

function ScheduledSnapshot({
  table,
  days,
  onChange,
}: {
  table: DatabaseTable
  days: SnapshotDays
  onChange: (days: SnapshotDays) => void
}) {
  const items = snapshotDayChoices(days)
  return (
    <div className="flex flex-col gap-1.5 p-3">
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">Scheduled snapshot</span>
        <Select<SnapshotDays>
          items={items}
          value={days}
          onValueChange={(value) => value !== null && onChange(value)}
        >
          <SelectTrigger size="sm" aria-label={`How often ${tableName(table)} is read in full`}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {items.map((item) => (
              <SelectItem key={item.value} value={item.value}>
                {item.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <span className="text-muted-foreground">
        {days === 'off' ? 'Deleted rows stay.' : 'Re-reads the table to catch deletes.'}
      </span>
    </div>
  )
}

function TableSize({ table }: { table: DatabaseTable }) {
  const size = sizeLabel(table.sizeBytes)
  return (
    <span className="text-muted-foreground w-28 shrink-0 text-right tabular-nums">
      {rowsLabel(table.estimatedRows)}
      {size && ` · ${size}`}
    </span>
  )
}

function TableRow({
  table,
  checked,
  read,
  onToggle,
}: {
  table: DatabaseTable
  checked: boolean
  read: ReactNode
  onToggle: (checked: boolean) => void
}) {
  const id = `table-${tableName(table)}`
  return (
    <div className={`${ROW} has-disabled:hover:bg-transparent`}>
      <Label htmlFor={id} className="min-w-0 flex-1 gap-3 self-stretch text-xs font-normal">
        <Checkbox
          id={id}
          checked={checked}
          disabled={!table.readable && !checked}
          onCheckedChange={(value) => onToggle(value === true)}
        />
        <span className={`min-w-0 truncate ${table.readable ? '' : 'text-muted-foreground'}`}>
          {table.name}
        </span>
        {table.kind !== 'table' && (
          <Badge variant="outline">{table.kind === 'view' ? 'View' : 'Partitioned'}</Badge>
        )}
      </Label>
      {read}
      {!table.readable && (
        <WithReason reason="Grant this role SELECT on it.">
          <LockIcon className="size-3" />
          No access
        </WithReason>
      )}
      <TableSize table={table} />
    </div>
  )
}

function MissingRow({ name, onUntick }: { name: string; onUntick: () => void }) {
  const id = `table-${name}`
  return (
    <ItemLabel htmlFor={id} size="row" className="gap-3 pr-1">
      <Checkbox id={id} checked onCheckedChange={onUntick} />
      <span className="min-w-0 truncate">{name.slice(name.indexOf('.') + 1)}</span>
      <span className="text-destructive-foreground ml-auto shrink-0 pr-1">Not in the database</span>
    </ItemLabel>
  )
}

export function DatabaseTables({
  load,
  picked,
  cursors,
  changes,
  snapshotDays,
  onChange,
  onCursorChange,
  onSnapshotDaysChange,
  onConfirmHosts,
}: DatabaseTablesProps) {
  const searchStore = useLocalStore(createTextStore)
  const search = useStore(searchStore)
  if (load.status !== 'loaded') return <Waiting load={load} onConfirmHosts={onConfirmHosts} />
  const groups = shownTables(load.tables, picked, search)
  const chosen = new Set(picked)
  return (
    <div className="flex flex-col gap-2">
      <div className="has-[[data-slot=input-group-control]:focus-visible]:border-input-focus flex flex-col rounded-md border">
        <InputGroup variant="flush">
          <InputGroupAddon>
            <SearchIcon />
          </InputGroupAddon>
          <InputGroupInput
            className="text-xs/relaxed"
            aria-label="Search tables"
            placeholder="Search tables…"
            spellCheck={false}
            value={search}
            onChange={(event) => searchStore.edit(event.target.value)}
          />
        </InputGroup>
        <div className="flex max-h-72 flex-col overflow-y-auto p-1">
          {groups.map((group) => (
            <div key={group.schema} role="group" aria-label={group.schema} className="flex flex-col">
              <GroupLabel className="px-2 pt-2 pb-1">{group.schema}</GroupLabel>
              {group.missing.map((name) => (
                <MissingRow
                  key={name}
                  name={name}
                  onUntick={() => onChange(picked.filter((n) => n !== name))}
                />
              ))}
              {group.tables.map((table) => {
                const name = tableName(table)
                const checked = chosen.has(name)
                const shown = tableSettingsShown(table, checked, changes, cursors)
                return (
                  <TableRow
                    key={name}
                    table={table}
                    checked={checked}
                    onToggle={(ticked) => onChange(toggledTable(picked, table, ticked))}
                    read={
                      shown.cursor && (
                        <TableRead
                          table={table}
                          cursor={cursors[name] ?? null}
                          changes={changes}
                          days={shown.snapshotDays ? snapshotDaysOf(snapshotDays, name) : null}
                          onCursorChange={(cursor) => onCursorChange(name, cursor)}
                          onSnapshotDaysChange={(days) => onSnapshotDaysChange(name, days)}
                        />
                      )
                    }
                  />
                )
              })}
            </div>
          ))}
          {groups.length === 0 && (
            <p className="text-muted-foreground p-2 text-xs">
              {search.trim() === '' ? 'This role sees no tables.' : 'No matches'}
            </p>
          )}
        </div>
      </div>
      <FieldDescription>{pickedLabel(picked, load.tables)}</FieldDescription>
    </div>
  )
}
