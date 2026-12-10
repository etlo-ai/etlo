import { useQueryClient } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { CornerDownRightIcon } from 'lucide-react'
import { TableIcon } from '~/components/icons'
import { ItemButton, ItemRow } from '~/components/ui/item'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { modelNameOf } from '~/features/data/tables/model-checks-model'
import { tableRowsAhead } from '~/features/data/tables/table-rows-query'
import type { TreeRowKind } from '~/features/data/tables/table-tree'
import { cn } from '~/lib/cn'
import { client } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

function warmTable(queryClient: ReturnType<typeof useQueryClient>, table: string) {
  void queryClient.prefetchQuery(tableRowsAhead(table))
  const modelName = modelNameOf(table)
  if (modelName !== null) {
    void queryClient.prefetchQuery({
      queryKey: queryKeys.modelChecks.one(modelName),
      queryFn: () => client.models.modelChecks(modelName),
    })
  }
}

export function QualifiedName({ name, quiet }: { name: string; quiet?: string }) {
  const muted = quiet !== undefined && name.startsWith(quiet) ? quiet.length : name.indexOf('.') + 1
  return (
    <span className="truncate text-ui">
      <span className="text-muted-foreground">{name.slice(0, muted)}</span>
      {name.slice(muted)}
    </span>
  )
}

export const LIST_ROW = 'flex min-h-9 items-center gap-3 px-4 py-2 text-ui'

export function TableListRow({
  table,
  onOpen,
  trailing,
  children,
}: {
  table: string
  onOpen: (table: string) => void
  trailing?: ReactNode
  children: ReactNode
}) {
  const queryClient = useQueryClient()
  const warm = () => warmTable(queryClient, table)
  return (
    <ItemButton
      size="list"
      className="gap-3 rounded-none px-4 py-2 focus-visible:ring-inset"
      aria-label={`Open ${table}`}
      trailing={trailing}
      onPointerEnter={warm}
      onPointerDown={warm}
      onFocus={warm}
      onClick={() => onOpen(table)}
    >
      {children}
    </ItemButton>
  )
}

export function OpenTableRow({
  table,
  onOpen,
  className,
  children,
}: {
  table: string
  onOpen: (table: string) => void
  className?: string
  children: ReactNode
}) {
  const queryClient = useQueryClient()
  const warm = () => warmTable(queryClient, table)
  return (
    <ItemRow
      flush
      className={className}
      aria-label={`Open ${table}`}
      onPointerEnter={warm}
      onPointerDown={warm}
      onFocus={warm}
      onClick={() => onOpen(table)}
    >
      {children}
    </ItemRow>
  )
}

export function RowMeta({ className, children }: { className?: string; children?: ReactNode }) {
  return (
    <span
      className={cn(
        'text-muted-foreground shrink-0 text-right text-xs whitespace-nowrap tabular-nums',
        className,
      )}
    >
      {children}
    </span>
  )
}

const TREE_HINTS: Record<Exclude<TreeRowKind, 'table'>, string> = {
  'child-table': 'Child table: one row per item of a list in each record of the table above',
  'child-stream': 'Read once per record of the table above',
}

export function TreeIcon({ kind }: { kind: TreeRowKind }) {
  if (kind === 'table') return <TableIcon className="text-muted-foreground size-3.5 shrink-0" />
  return (
    <Tooltip>
      <TooltipTrigger render={<span className="flex shrink-0" />}>
        <CornerDownRightIcon className="text-muted-foreground size-3.5" />
      </TooltipTrigger>
      <TooltipContent>{TREE_HINTS[kind]}</TooltipContent>
    </Tooltip>
  )
}
