import { useQueryClient } from '@tanstack/react-query'
import { ArrowUpRightIcon, ChevronRightIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { DashboardIcon, ModelCheckAlertIcon, ModelCheckIcon, WarningIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { ItemRow } from '~/components/ui/item'
import { prefetchDashboard } from '~/features/dashboard/dashboard-data'
import type { KeptValueChanges } from '~/lib/engine'
import { cn } from '~/lib/cn'
import { plural } from '~/lib/format'
import {
  checkChangeRows,
  checkRowsByModel,
  CheckChangesList,
  type CheckChangeRow,
} from './check-changes-badge'
import { useCauseNames } from './use-turn-value-changes'
import {
  alsoMovedNote,
  byDashboard,
  changeLines,
  listCounts,
  othersMovedLine,
  valueChangesLine,
  type CauseNames,
  type DashboardChanges,
} from './value-changes-text'
import { QualifiedName } from '~/features/data/tables/table-row'
import { FailureRow, WidgetChangeRows } from './widget-change-rows'

type KeptWidgetChange = KeptValueChanges['changed'][number]

function Fold({
  icon,
  title,
  name,
  count,
  preview,
  action,
  defaultOpen,
  flush,
  children,
}: {
  icon: ReactNode
  title: string
  name?: ReactNode
  count?: number
  preview: string
  action?: ReactNode
  defaultOpen: boolean
  flush: boolean
  children: ReactNode
}) {
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger
        render={
          <ItemRow
            className="bg-subtle"
            flush={flush}
            size={flush ? 'list' : 'row'}
            aria-label={count === undefined ? title : `${title}, ${count}`}
          />
        }
      >
        <span className="flex shrink-0 items-center gap-2">
          <ChevronRightIcon className="text-muted-foreground group-hover/item-row:text-foreground transition-[rotate,color] group-has-[button[aria-expanded=true]]/item-row:rotate-90" />
          {icon}
          <span className="text-foreground font-medium">{name ?? title}</span>
          {count !== undefined && (
            <span className="text-muted-foreground text-2xs tabular-nums">{count}</span>
          )}
        </span>
        <span className="text-muted-foreground ms-auto min-w-0 truncate text-end text-xs">{preview}</span>
        {action}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className={cn('flex gap-2 py-2', flush ? 'px-4' : 'px-3')}>
          <span aria-hidden className="w-3.5 shrink-0" />
          <div className="flex min-w-0 flex-1 flex-col gap-2">{children}</div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function DashboardFold({
  group,
  names,
  defaultOpen,
  flush,
  onOpenDashboard,
}: {
  group: DashboardChanges
  names: CauseNames
  defaultOpen: boolean
  flush: boolean
  onOpenDashboard: (id: string) => void
}) {
  const queryClient = useQueryClient()
  const prefetch = () => prefetchDashboard(queryClient, group.dashboard.id)
  const open = `Open ${group.dashboard.title}`
  return (
    <Fold
      icon={<DashboardIcon className="text-muted-foreground" />}
      title={group.dashboard.title}
      count={group.widgets.length}
      preview="At its default filters"
      action={
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={open}
          tooltip={open}
          onClick={() => onOpenDashboard(group.dashboard.id)}
          onPointerEnter={prefetch}
          onFocus={prefetch}
        >
          <ArrowUpRightIcon />
        </Button>
      }
      defaultOpen={defaultOpen}
      flush={flush}
    >
      <WidgetChangeRows widgets={group.widgets} noteOf={(entry) => alsoMovedNote(entry, names)} />
    </Fold>
  )
}

const isBroken = (entry: KeptWidgetChange) => changeLines(entry).some((line) => line.kind === 'failure')

const failureText = (entry: KeptWidgetChange) =>
  changeLines(entry)
    .filter((line) => line.kind === 'failure')
    .map((line) => line.text)
    .join(' · ')

function BrokenRows({ changes, broken }: { changes: KeptValueChanges; broken: readonly KeptWidgetChange[] }) {
  return (
    <ul className="flex flex-col">
      {changes.failingModels.map((model) => (
        <FailureRow key={model.name} title={`models.${model.name}`} text={model.error} />
      ))}
      {broken.map((entry) => (
        <FailureRow
          key={`${entry.dashboard.id}/${entry.widget.id}`}
          title={entry.widget.title}
          aside={entry.dashboard.title}
          text={failureText(entry)}
        />
      ))}
    </ul>
  )
}

function checksPreview(rows: readonly CheckChangeRow[]) {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.verb, (counts.get(row.verb) ?? 0) + 1)
  const [only] = counts
  if (counts.size === 1 && only) {
    const [verb, count] = only
    if (verb === 'now only warns') return count === 1 ? 'Check now only warns' : 'Checks now only warn'
    return `${count === 1 ? 'Check' : 'Checks'} ${verb}`
  }
  return [...counts]
    .map(([verb, count], index) => (index === 0 ? `${plural(count, 'check')} ${verb}` : `${count} ${verb}`))
    .join(' · ')
}

const isWeakened = (row: CheckChangeRow) => row.verb === 'removed' || row.verb === 'now only warns'

function checksIcon(rows: readonly CheckChangeRow[]) {
  if (rows.some(isWeakened)) return <ModelCheckAlertIcon className="text-warning-foreground" />
  return <ModelCheckIcon className="text-muted-foreground" />
}

const dashboardFold = (id: string) => `dashboard:${id}`

const checksFold = (model: string) => `checks:${model}`

function foldsOf(changes: KeptValueChanges) {
  const broken = changes.changed.filter(isBroken)
  const groups = byDashboard({ ...changes, changed: changes.changed.filter((entry) => !isBroken(entry)) })
  const checked = checkRowsByModel(changes.checkChanges ? checkChangeRows(changes.checkChanges) : [])
  const brokenCount = changes.failingModels.length + broken.length
  const order = [
    ...(brokenCount > 0 ? ['broken'] : []),
    ...groups.map((group) => dashboardFold(group.dashboard.id)),
    ...checked.map(([model]) => checksFold(model)),
  ]
  return { broken, groups, checked, brokenCount, first: order[0] }
}

function quietLines(changes: KeptValueChanges, othersMoved: string | null) {
  const counts = listCounts({ ...changes, unchanged: 0 })
  const moved = changes.changed.length + counts.length > 0
  const steady = moved || changes.unchanged === 0 ? counts : ['No dashboard changed']
  const lines = steady.length > 0 ? [steady.join(' · ')] : []
  return othersMoved === null ? lines : [...lines, othersMoved]
}

function Sentences({ lines, className }: { lines: readonly string[]; className: string }) {
  return lines.map((text) => (
    <p key={text} className={cn('text-muted-foreground', className)}>
      {text}
    </p>
  ))
}

export function TurnValueChangesList({
  changes,
  onOpenDashboard,
}: {
  changes: KeptValueChanges
  onOpenDashboard: (id: string) => void
}) {
  const names = useCauseNames()
  return <ValueChangesList changes={changes} names={names} onOpenDashboard={onOpenDashboard} />
}

export function ValueChangesList({
  changes,
  names,
  flush = false,
  onOpenDashboard,
}: {
  changes: KeptValueChanges
  names: CauseNames
  flush?: boolean
  onOpenDashboard: (id: string) => void
}) {
  const { broken, groups, checked, brokenCount, first } = foldsOf(changes)
  const quiet = quietLines(changes, othersMovedLine(changes, names))
  const lines = first === undefined && quiet.length === 0 ? [valueChangesLine(changes)] : quiet
  const line = flush ? 'px-4 py-3' : 'py-2'
  return (
    <div className="divide-divider flex w-full flex-col divide-y text-xs">
      {brokenCount > 0 && (
        <Fold
          icon={<WarningIcon className="text-destructive-foreground" />}
          title="Broken"
          count={brokenCount}
          preview={[
            ...changes.failingModels.map((model) => `models.${model.name}`),
            ...broken.map((entry) => entry.widget.title),
          ].join(', ')}
          defaultOpen={first === 'broken'}
          flush={flush}
        >
          <BrokenRows changes={changes} broken={broken} />
        </Fold>
      )}
      {groups.map((group) => (
        <DashboardFold
          key={group.dashboard.id}
          group={group}
          names={names}
          defaultOpen={first === dashboardFold(group.dashboard.id)}
          flush={flush}
          onOpenDashboard={onOpenDashboard}
        />
      ))}
      {checked.map(([model, rows]) => (
        <Fold
          key={model}
          icon={checksIcon(rows)}
          title={`models.${model}`}
          name={<QualifiedName name={`models.${model}`} />}
          count={rows.length}
          preview={checksPreview(rows)}
          defaultOpen={first === checksFold(model)}
          flush={flush}
        >
          <CheckChangesList model={model} rows={rows} />
        </Fold>
      ))}
      <Sentences lines={lines} className={line} />
    </div>
  )
}
