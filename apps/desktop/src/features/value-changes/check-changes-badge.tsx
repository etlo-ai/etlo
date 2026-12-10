import { useQuery } from '@tanstack/react-query'
import { CheckIcon } from 'lucide-react'
import { WarningIcon } from '~/components/icons'
import { Badge } from '~/components/ui/badge'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { useKeptValueChanges } from '~/features/value-changes/use-turn-value-changes'
import { checkFinding } from '~/features/data/tables/model-checks-model'
import {
  client,
  type ModelCheckChangeItem,
  type ModelCheckChanges,
  type ModelChecksDetail,
} from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { cn } from '~/lib/cn'
import { plural } from '~/lib/format'

function weakenedChecksLine(checkChanges: ModelCheckChanges | undefined): string | null {
  if (!checkChanges) return null
  const parts = [
    checkChanges.removed.length > 0 ? `${plural(checkChanges.removed.length, 'check')} removed` : null,
    checkChanges.downgraded.length > 0
      ? `${plural(checkChanges.downgraded.length, 'check')} downgraded`
      : null,
  ].filter((part) => part !== null)
  return parts.length > 0 ? parts.join(' · ') : null
}

export function CheckChangesBadge({ checkChanges }: { checkChanges: ModelCheckChanges | undefined }) {
  const line = weakenedChecksLine(checkChanges)
  if (line === null) return null
  return (
    <Badge variant="warning">
      <WarningIcon data-icon="inline-start" />
      {line}
    </Badge>
  )
}

export function TurnCheckChangesBadge({ turnId }: { turnId: string | null }) {
  const changes = useKeptValueChanges(turnId ?? undefined)
  return <CheckChangesBadge checkChanges={changes?.checkChanges} />
}

type CheckChangeVerb = 'removed' | 'now only warns' | 'changed' | 'added'

export interface CheckChangeRow {
  model: string
  id: string
  verb: CheckChangeVerb
  summary: string
  onFail: 'block' | 'warn'
}

export function checkChangeRows(checkChanges: ModelCheckChanges): CheckChangeRow[] {
  const row = (verb: CheckChangeVerb) => (item: ModelCheckChangeItem) => ({ ...item, verb })
  return [
    ...checkChanges.removed.map(row('removed')),
    ...checkChanges.downgraded.map((item) => ({ ...item, verb: 'now only warns' as const, onFail: item.to })),
    ...checkChanges.edited.map(row('changed')),
    ...checkChanges.added.map(row('added')),
  ]
}

type RowState =
  | { kind: 'weakened' }
  | { kind: 'passes' }
  | { kind: 'fails'; finding: string }
  | { kind: 'unknown' }

function rowState(row: CheckChangeRow, detail: ModelChecksDetail | undefined): RowState {
  if (row.verb === 'removed' || row.verb === 'now only warns') return { kind: 'weakened' }
  const outcome = detail?.checks.find((check) => check.id === row.id)
  if (!outcome) return { kind: 'unknown' }
  if (outcome.status === 'passed') return { kind: 'passes' }
  const definition = detail?.definitions.find((check) => check.id === row.id)
  return { kind: 'fails', finding: checkFinding(outcome, definition) }
}

function StateIcon({ state, onFail }: { state: RowState; onFail: 'block' | 'warn' }) {
  switch (state.kind) {
    case 'weakened':
      return <WarningIcon className="text-warning-foreground size-3.5 shrink-0" />
    case 'passes':
      return <CheckIcon className="text-success-foreground size-3.5 shrink-0" />
    case 'fails':
      return (
        <WarningIcon
          className={cn(
            'size-3.5 shrink-0',
            onFail === 'block' ? 'text-destructive-foreground' : 'text-warning-foreground',
          )}
        />
      )
    case 'unknown':
      return <span className="size-3.5 shrink-0" />
  }
}

const onFailText = (onFail: 'block' | 'warn') =>
  onFail === 'block' ? 'Stops the rebuild if it fails' : 'Warns if it fails'

function textTone(state: RowState, onFail: 'block' | 'warn'): string {
  switch (state.kind) {
    case 'fails':
      return onFail === 'block' ? 'text-destructive-foreground' : 'text-warning-foreground'
    case 'weakened':
      return 'text-muted-foreground'
    case 'passes':
    case 'unknown':
      return 'text-foreground'
  }
}

function CheckChangeRowView({
  row,
  detail,
  showVerb,
}: {
  row: CheckChangeRow
  detail: ModelChecksDetail | undefined
  showVerb: boolean
}) {
  const state = rowState(row, detail)
  const weakened = state.kind === 'weakened'
  return (
    <Tooltip>
      <TooltipTrigger
        render={<li className="grid min-h-7 grid-cols-[0.875rem_minmax(0,1fr)_auto] items-center gap-x-2" />}
      >
        <StateIcon state={state} onFail={row.onFail} />
        <span className={cn('min-w-0 truncate text-ui', textTone(state, row.onFail))}>
          {state.kind === 'fails' ? state.finding : row.summary || row.id}
        </span>
        {(showVerb || weakened) && (
          <span className="text-muted-foreground shrink-0 text-end first-letter:uppercase">{row.verb}</span>
        )}
      </TooltipTrigger>
      <TooltipContent>
        {row.id}: {onFailText(row.onFail)}
      </TooltipContent>
    </Tooltip>
  )
}

export function checkRowsByModel(rows: readonly CheckChangeRow[]): [string, CheckChangeRow[]][] {
  const groups = new Map<string, CheckChangeRow[]>()
  for (const row of rows) groups.set(row.model, [...(groups.get(row.model) ?? []), row])
  return [...groups]
}

export function CheckChangesList({ model, rows }: { model: string; rows: readonly CheckChangeRow[] }) {
  const current = useQuery({ queryKey: queryKeys.modelChecks.list, queryFn: client.models.checks })
  const showVerb = new Set(rows.map((row) => row.verb)).size > 1
  const detail = current.data?.find((entry) => entry.model === model)
  return (
    <ul className="flex flex-col">
      {rows.map((row) => (
        <CheckChangeRowView key={`${row.verb}/${row.id}`} row={row} detail={detail} showVerb={showVerb} />
      ))}
    </ul>
  )
}
