import { ChipGroup, type ChipOption } from '~/components/ui/chip-group'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Switch } from '~/components/ui/switch'
import {
  SettingRow,
  SettingsField,
  SettingsSection,
} from '~/features/dashboard-editor/settings/settings-section'
import { columnLabel, shownColumns } from '~/features/dashboard-editor/table/table-columns'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { DEFAULT_PAGE_SIZE } from '~/features/dashboard/widgets/table'
import type { ColumnKind } from '~/lib/engine'

type SortDirection = 'asc' | 'desc'

type PageSize = `${number}`

const PAGE_SIZES = [10, 25, DEFAULT_PAGE_SIZE]

function pageSizeOptions(current: number): ChipOption<PageSize>[] {
  const sizes = PAGE_SIZES.includes(current) ? PAGE_SIZES : [...PAGE_SIZES, current]
  return sizes.toSorted((a, b) => a - b).map((size) => ({ value: `${size}` as const, label: `${size}` }))
}

function directionOptions(kind: ColumnKind | undefined): ChipOption<SortDirection>[] {
  const [desc, asc] =
    kind === 'number'
      ? ['Largest first', 'Smallest first']
      : kind === 'date' || kind === 'timestamp'
        ? ['Newest first', 'Oldest first']
        : ['Z to A', 'A to Z']
  const options: ChipOption<SortDirection>[] = [
    { value: 'desc', label: desc },
    { value: 'asc', label: asc },
  ]
  return kind === 'number' || kind === 'date' || kind === 'timestamp' ? options : options.toReversed()
}

const firstDirection = (kind: ColumnKind | undefined): SortDirection =>
  kind === 'number' || kind === 'date' || kind === 'timestamp' ? 'desc' : 'asc'

const QUERY_ORDER = '__query_order'

export function TableRowsSection({ widget, data, set }: WidgetSectionProps) {
  if (widget.type !== 'table') return null
  const columns = data?.result?.columns ?? []
  const kindOf = (name: string) => columns.find((column) => column.name === name)?.kind
  const sort = widget.sort
  const pageSize = widget.pageSize ?? DEFAULT_PAGE_SIZE
  const sortable = shownColumns(
    widget,
    columns.map((column) => column.name),
  )
  if (sort && !sortable.includes(sort.column)) sortable.push(sort.column)
  const items = [
    { value: QUERY_ORDER, label: 'Query order' },
    ...sortable.map((name) => ({ value: name, label: columnLabel(widget, name) })),
  ]

  return (
    <SettingsSection title="Rows" description="Viewers can still re-sort by clicking a column header.">
      <SettingsField label="Rows per page">
        <ChipGroup
          fill
          aria-label="Rows per page"
          value={`${pageSize}`}
          options={pageSizeOptions(pageSize)}
          onValueChange={(next) => set({ pageSize: Number(next) })}
        />
      </SettingsField>
      <SettingRow label="Start sorted by">
        <Select
          items={items}
          value={sort?.column ?? QUERY_ORDER}
          onValueChange={(column) =>
            set({
              sort:
                column === null || column === QUERY_ORDER
                  ? undefined
                  : { column, direction: firstDirection(kindOf(column)) },
            })
          }
        >
          <SelectTrigger aria-label="Start sorted by" className="w-40">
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
      </SettingRow>
      {sort && (
        <ChipGroup
          fill
          aria-label="Sort direction"
          value={sort.direction}
          options={directionOptions(kindOf(sort.column))}
          onValueChange={(direction) => set({ sort: { column: sort.column, direction } })}
        />
      )}
      <SettingRow label="Totals row" description="Shows a summary row under the table.">
        <Switch
          aria-label="Totals row"
          checked={Boolean(widget.totals)}
          onCheckedChange={(totals) => set({ totals: totals || undefined })}
        />
      </SettingRow>
    </SettingsSection>
  )
}
