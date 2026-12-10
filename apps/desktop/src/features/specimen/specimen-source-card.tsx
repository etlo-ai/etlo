import { ChevronRightIcon, EllipsisIcon } from 'lucide-react'
import { ConnectorLogo } from '~/components/connector-logo'
import { Status } from '~/components/status'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { FOCUS_RING } from '~/components/ui/focus'
import { ItemRow } from '~/components/ui/item'
import { Panel, PanelHeader } from '~/components/ui/panel'
import { Spinner } from '~/components/ui/spinner'
import { QualifiedName, RowMeta, TreeIcon } from '~/features/data/tables/table-row'
import { sourceDetails } from '~/features/specimen/specimen-parts'
import type { SampleSource, SampleTable } from '~/features/specimen/specimen-sample'
import { cn } from '~/lib/cn'
import { useLocalStore, useStore } from '~/lib/effect-store'
import { formatValue, plural } from '~/lib/format'
import { createStore } from '~/lib/store'

const noop = () => undefined

const READING_ROW = 'bg-info/6'

function createSourceCardStore(open: boolean, shown: readonly string[]) {
  return createStore({ open, shown: new Set(shown) }, (read, publish) => ({
    setOpen: (next: boolean) => publish({ ...read(), open: next }),
    toggle: (table: string) => {
      const shownNow = new Set(read().shown)
      if (shownNow.has(table)) shownNow.delete(table)
      else shownNow.add(table)
      publish({ ...read(), shown: shownNow })
    },
  }))
}

interface TableRowsProps {
  table: SampleTable
  reading: boolean
  shown: boolean
  onToggle: () => void
}

function TableRows({ table, reading, shown, onToggle }: TableRowsProps) {
  const count = table.childTables.length
  const parent = (
    <ItemRow flush className={cn(reading && READING_ROW)} aria-label={`Open ${table.name}`} onClick={noop}>
      {reading ? <Spinner className="text-info size-3.5 shrink-0" /> : <TreeIcon kind="table" />}
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <QualifiedName name={table.name} />
        {count > 0 && (
          <Button
            variant="secondary"
            size="xs"
            aria-expanded={shown}
            aria-label={`${shown ? 'Hide' : 'Show'} ${count} sub-tables of ${table.name}`}
            onClick={onToggle}
          >
            <ChevronRightIcon
              data-icon="inline-start"
              className={cn('transition-transform', shown && 'rotate-90')}
            />
            {plural(count, 'sub-table')}
          </Button>
        )}
      </span>
      <RowMeta className="w-24">{formatValue(table.rows)} rows</RowMeta>
      {reading ? (
        <RowMeta className="text-info-foreground w-32">Syncing…</RowMeta>
      ) : (
        <RowMeta className="w-32">{table.updated}</RowMeta>
      )}
    </ItemRow>
  )
  const children = shown && count > 0 && (
    <div data-data-reveal className="relative">
      <span aria-hidden className="bg-divider pointer-events-none absolute top-0 bottom-3 left-5.5 w-px" />
      {table.childTables.map((child) => (
        <ItemRow
          key={child.name}
          flush
          className={cn(reading && READING_ROW)}
          aria-label={`Open ${child.name}`}
          onClick={noop}
        >
          <span aria-hidden className="w-3.5 shrink-0" />
          <span className="flex min-w-0 flex-1 items-center gap-2">
            <QualifiedName name={child.name} quiet={`${table.name}__`} />
          </span>
          <RowMeta className="w-24">{formatValue(child.rows)} rows</RowMeta>
          <RowMeta className="w-32" />
        </ItemRow>
      ))}
    </div>
  )
  return (
    <div>
      {parent}
      {children}
    </div>
  )
}

interface SourceCardProps {
  source: SampleSource
  defaultOpen?: boolean
}

export function SourceCard({ source, defaultOpen = false }: SourceCardProps) {
  const card = useLocalStore(() =>
    createSourceCardStore(
      defaultOpen,
      source.tables.filter((table) => table.childTables.length > 0).map((table) => table.name),
    ),
  )
  const { open, shown } = useStore(card)
  const syncing = source.reading !== null
  return (
    <Collapsible open={open} onOpenChange={card.setOpen}>
      <Panel className="relative">
        {syncing && (
          <div aria-hidden className="bg-info/15 absolute inset-x-0 top-0 h-0.5 overflow-hidden">
            <div data-sync-bar className="bg-info h-full w-1/2 rounded-full" />
          </div>
        )}
        <PanelHeader border={open ? 'bottom' : 'none'} className="flex-nowrap gap-3 py-3">
          <CollapsibleTrigger
            className={cn('group flex min-w-0 flex-1 items-center gap-3 rounded-sm text-left', FOCUS_RING)}
            aria-label={`${open ? 'Hide' : 'Show'} the tables of ${source.name}`}
          >
            <ChevronRightIcon className="text-muted-foreground group-hover:text-foreground size-3.5 shrink-0 group-data-open:rotate-90" />
            <ConnectorLogo id={source.id} />
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="truncate text-sm leading-tight font-medium">{source.name}</span>
              <span className="text-muted-foreground truncate text-xs tabular-nums">
                {source.schedule} · {sourceDetails(source)}
              </span>
            </span>
          </CollapsibleTrigger>
          <Status tone={source.status.tone} label={source.status.label} pending={source.status.pending} />
          <div className="flex shrink-0 items-center gap-1">
            <Button variant="outline" size="sm" onClick={noop}>
              {syncing ? 'Stop sync' : 'Sync now'}
            </Button>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`More actions for ${source.name}`}
                    tooltip="More actions"
                  >
                    <EllipsisIcon />
                  </Button>
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem>Settings…</DropdownMenuItem>
                <DropdownMenuItem disabled={syncing}>Resync…</DropdownMenuItem>
                <DropdownMenuItem variant="destructive">Delete…</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </PanelHeader>
        <CollapsibleContent>
          <div className="divide-divider flex flex-col divide-y">
            {source.tables.map((table) => (
              <TableRows
                key={table.name}
                table={table}
                reading={source.reading === table.name}
                shown={shown.has(table.name)}
                onToggle={() => card.toggle(table.name)}
              />
            ))}
          </div>
        </CollapsibleContent>
      </Panel>
    </Collapsible>
  )
}
