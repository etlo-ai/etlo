import { DragDropProvider, type DragEndEvent } from '@dnd-kit/react'
import { useSortable } from '@dnd-kit/react/sortable'
import { move } from '@dnd-kit/helpers'
import { ArrowDownIcon, ArrowUpIcon, ChevronRightIcon, GripVerticalIcon } from 'lucide-react'
import { ErrorIcon } from '~/components/icons'
import { cn } from '~/lib/cn'
import { Button } from '~/components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { ItemButton } from '~/components/ui/item'
import { POPUP_SURFACE } from '~/components/ui/surface'
import { Switch } from '~/components/ui/switch'
import { columnProblem } from '~/features/dashboard-editor/table/cell-rules'
import {
  COLUMN_DRAG_PLUGINS,
  COLUMN_SENSORS,
  COLUMN_SORTABLE_PLUGINS,
} from '~/features/dashboard-editor/table/column-drag'
import { ColumnSettings, type ResultColumn } from '~/features/dashboard-editor/table/column-settings'
import { TONE_DOT } from '~/features/dashboard-editor/table/rules-editor'
import { SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import {
  columnLabel,
  columnList,
  shownColumns,
  withDropped,
  withMoved,
  withShown,
} from '~/features/dashboard-editor/table/table-columns'
import { createTableColumnsStore } from '~/features/dashboard-editor/table/table-columns-store'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { WidgetDef } from '~/lib/engine'

export function TableColumnsSection({ widget, data, set }: WidgetSectionProps) {
  const columnsStore = useLocalStore(createTableColumnsStore)
  const { open, dragged } = useStore(columnsStore)
  if (widget.type !== 'table') return null
  const result = data?.result
  const columns = result?.columns ?? []
  const rows = result?.rows ?? []
  const names = columns.map((column) => column.name)
  const listed = columnList(widget, names)
  const shownCount = listed.filter((column) => column.shown).length
  const order = dragged ?? listed.map((column) => column.name)
  const byName = new Map(columns.map((column) => [column.name, column]))

  function onDragEnd(event: DragEndEvent) {
    const dropped = columnsStore.endDrag(event.canceled)
    if (dropped) set({ visible: withDropped(widget, names, dropped) })
  }

  return (
    <SettingsSection
      title="Columns"
      description="Show, hide and order them; open one for how its cells look."
    >
      {columns.length === 0 ? (
        <p className="text-muted-foreground text-xs">The columns show once the query has run.</p>
      ) : (
        <DragDropProvider
          sensors={COLUMN_SENSORS}
          plugins={COLUMN_DRAG_PLUGINS}
          onDragStart={() => columnsStore.startDrag(order)}
          onDragOver={(event) => columnsStore.reorderDrag((current) => move(current, event))}
          onDragEnd={onDragEnd}
        >
          <div className="-mx-2 flex flex-col">
            {order.map((name, index) => {
              const column = byName.get(name)
              if (!column) return null
              const shown = listed.some((entry) => entry.name === name && entry.shown)
              const at = shownColumns(widget, names).indexOf(name)
              return (
                <ColumnRow
                  key={name}
                  index={index}
                  label={columnLabel(widget, name)}
                  widget={widget}
                  column={column}
                  rows={rows}
                  error={data?.error}
                  shown={shown}
                  open={open === name}
                  onOpenChange={(next) => columnsStore.setOpen(name, next)}
                  onShow={(next) => set({ visible: withShown(widget, names, name, next) })}
                  lastShown={shown && shownCount === 1}
                  onMove={
                    shown
                      ? {
                          up: at > 0 ? () => set({ visible: withMoved(widget, names, name, -1) }) : undefined,
                          down:
                            at < shownCount - 1
                              ? () => set({ visible: withMoved(widget, names, name, 1) })
                              : undefined,
                        }
                      : undefined
                  }
                  set={set}
                />
              )
            })}
          </div>
        </DragDropProvider>
      )}
    </SettingsSection>
  )
}

interface ColumnRowProps {
  index: number
  label: string
  widget: WidgetDef
  column: ResultColumn
  rows: readonly Record<string, unknown>[]
  error: string | null | undefined
  shown: boolean
  lastShown: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  onShow: (shown: boolean) => void
  onMove: { up: (() => void) | undefined; down: (() => void) | undefined } | undefined
  set: WidgetSectionProps['set']
}

function ColumnRow({
  index,
  label,
  widget,
  column,
  rows,
  error,
  shown,
  lastShown,
  open,
  onOpenChange,
  onShow,
  onMove,
  set,
}: ColumnRowProps) {
  const { ref, handleRef, isDragging } = useSortable({
    id: column.name,
    index,
    disabled: !shown,
    data: { label },
    transition: { duration: 200, easing: 'ease' },
    plugins: COLUMN_SORTABLE_PLUGINS,
  })
  const rules = widget.columns?.[column.name]?.rules ?? []
  const problem = columnProblem(error, column.name)
  return (
    <Collapsible
      ref={ref}
      open={open}
      onOpenChange={onOpenChange}
      className={cn('bg-background rounded-lg', open && 'bg-subtle pb-3', isDragging && POPUP_SURFACE)}
    >
      <div className="flex items-center gap-1.5 px-1 py-1.5">
        <Button
          variant="ghost"
          size="icon-sm"
          ref={handleRef}
          disabled={!shown}
          aria-label={`Move ${label} (drag, or Space and the arrow keys)`}
          tooltip="Drag to reorder"
          className="cursor-grab"
        >
          <GripVerticalIcon />
        </Button>
        <Switch
          size="sm"
          checked={shown}
          disabled={lastShown}
          aria-label={`Show ${label}`}
          onCheckedChange={onShow}
        />
        <CollapsibleTrigger render={<ItemButton size="row" className="w-auto min-w-0 flex-1" />}>
          <span className={cn('truncate', !shown && 'text-muted-foreground')}>{label}</span>
          {rules.map((rule, i) => (
            <span key={i} className={cn('size-1.5 shrink-0 rounded-full', TONE_DOT[rule.tone])} />
          ))}
          {problem && (
            <ErrorIcon
              aria-label={`${column.name} has a problem`}
              className="text-destructive-foreground size-3.5 shrink-0"
            />
          )}
          <ChevronRightIcon
            className={cn(
              'text-faint-foreground ml-auto size-3.5 shrink-0 transition-transform',
              open && 'rotate-90',
            )}
          />
        </CollapsibleTrigger>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Move ${label} up`}
          tooltip="Move up"
          disabled={!onMove?.up}
          onClick={onMove?.up}
        >
          <ArrowUpIcon />
        </Button>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={`Move ${label} down`}
          tooltip="Move down"
          disabled={!onMove?.down}
          onClick={onMove?.down}
        >
          <ArrowDownIcon />
        </Button>
      </div>
      <CollapsibleContent className="px-3 pt-2">
        <ColumnSettings widget={widget} column={column} rows={rows} error={error} set={set} />
      </CollapsibleContent>
    </Collapsible>
  )
}
