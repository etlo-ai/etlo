import type { ReactNode } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Badge } from '~/components/ui/badge'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '~/components/ui/dialog'
import { KeyValueRow } from '~/components/key-value-row'
import { dateLabel } from '~/features/dashboard/filters/filter-reading'
import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import { deferredComponent } from '~/lib/deferred-component'
import { useStore } from '~/lib/effect-store'
import type { ReadableStore } from '~/lib/store'
import {
  client,
  type DashboardFilter,
  type FilterValue,
  type FilterValues,
  type WidgetDef,
} from '~/lib/engine'
import { humanize } from '~/lib/format'
import { queryKeys } from '~/lib/query-keys'

const SqlFormattedContent = deferredComponent(() =>
  import('~/features/dashboard/drill/sql-code-content').then((m) => m.SqlFormattedContent),
)

export interface WidgetSqlDialogProps {
  dashboardId: string
  widget: WidgetDef
  filters: DashboardFilter[]
  filterStateStore: ReadableStore<FilterValues>
  dependencies: string[]
  onNavigate: (target: DrillTarget) => void
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function WidgetSqlDialog({ open, onOpenChange, ...props }: WidgetSqlDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="xl">
        <WidgetSqlDialogBody open={open} {...props} />
      </DialogContent>
    </Dialog>
  )
}

function WidgetSqlDialogBody({
  open,
  dashboardId,
  widget,
  filters,
  filterStateStore,
  dependencies,
  onNavigate,
}: Omit<WidgetSqlDialogProps, 'onOpenChange'>) {
  const filterState = useStore(filterStateStore)
  const query = useQuery({
    queryKey: queryKeys.dashboard.widgetSql(dashboardId, widget.id, filterState),
    queryFn: () => client.widgetSql(dashboardId, widget.id, filterState),
    enabled: open,
  })
  const applied = appliedFilters(query.data?.filters ?? [], filters, filterState)
  return (
    <SqlDialogBody
      title={widget.title}
      description={
        applied.length > 0
          ? 'The query behind this widget, with the current filter values written in.'
          : 'The query behind this widget.'
      }
      sql={query.data?.sql}
      pending={query.isPending}
      error={query.error?.message}
      inputs={<QueryInputs tables={dependencies} filters={applied} />}
      onNavigate={onNavigate}
    />
  )
}

interface SqlDialogBodyProps {
  title: string
  description: string
  sql: string | undefined
  comparisonSql?: string | null
  comparisonLabel?: string
  pending?: boolean
  error?: string
  inputs?: ReactNode
  onNavigate: (target: DrillTarget) => void
}

export interface SqlDialogProps extends SqlDialogBodyProps {
  open: boolean
  onOpenChange: (open: boolean) => void
}

export function SqlDialog({ open, onOpenChange, ...bodyProps }: SqlDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="xl">
        <SqlDialogBody {...bodyProps} />
      </DialogContent>
    </Dialog>
  )
}

function SqlDialogBody({
  title,
  description,
  sql,
  comparisonSql,
  comparisonLabel,
  pending = false,
  error,
  inputs,
  onNavigate,
}: SqlDialogBodyProps) {
  return (
    <>
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>
      {inputs}
      <SqlFormattedContent
        sql={sql}
        comparisonSql={comparisonSql}
        comparisonLabel={comparisonLabel}
        pending={pending}
        error={error}
        onNavigate={onNavigate}
      />
    </>
  )
}

interface AppliedFilter {
  id: string
  label: string
  value: string
}

function appliedFilters(ids: string[], definitions: DashboardFilter[], state: FilterValues) {
  const applied: AppliedFilter[] = []
  for (const id of ids) {
    const definition = definitions.find((filter) => filter.id === id)
    const value = id in state ? state[id] : definition?.default
    applied.push({ id, label: definition?.label ?? humanize(id), value: valueLabel(definition, value) })
  }
  return applied
}

function valueLabel(filter: DashboardFilter | undefined, value: FilterValue | undefined) {
  if (filter?.type === 'date_range') return dateLabel(value ?? null)
  if (value === undefined || value === null || value === '') return 'Any'
  if (Array.isArray(value)) return value.length > 0 ? value.join(', ') : 'Any'
  return String(value)
}

function QueryInputs({ tables, filters }: { tables: string[]; filters: AppliedFilter[] }) {
  if (tables.length === 0 && filters.length === 0) return null
  return (
    <div className="flex flex-col">
      {tables.length > 0 && (
        <KeyValueRow label="Reads">
          <span className="flex min-w-0 flex-wrap gap-1">
            {tables.map((table) => (
              <Badge key={table} variant="outline" mono>
                {table}
              </Badge>
            ))}
          </span>
        </KeyValueRow>
      )}
      {filters.length > 0 && (
        <KeyValueRow label="Filters">
          <span className="flex min-w-0 flex-wrap gap-1">
            {filters.map((filter) => (
              <Badge key={filter.id} className="max-w-full">
                <span className="text-muted-foreground">{filter.label}:</span>
                <span className="truncate">{filter.value}</span>
              </Badge>
            ))}
          </span>
        </KeyValueRow>
      )}
    </div>
  )
}
