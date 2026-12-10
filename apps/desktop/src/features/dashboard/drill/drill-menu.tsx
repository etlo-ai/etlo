import { EllipsisIcon, PercentIcon, SearchIcon } from 'lucide-react'
import {
  BarChartIcon,
  CopyIcon,
  DownloadIcon,
  ExpandIcon,
  ImageIcon,
  SqlIcon,
  TableIcon,
} from '~/components/icons'
import { Button } from '~/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from '~/components/ui/dropdown-menu'
import { MENU_LABEL } from '~/components/ui/menu-item'
import { toast } from '~/components/ui/toast'
import { widgetDataText } from '~/features/dashboard/widgets/copy-data'
import { PIVOT_DISPLAY_OPTIONS, type PivotDisplayMode } from '~/features/dashboard/widgets/pivot'
import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import {
  createSqlDialogStore,
  createWidgetMenuFreezeStore,
} from '~/features/dashboard/drill/drill-menu-store'
import { WidgetSqlDialog } from '~/features/dashboard/drill/sql-dialog'
import { useNow } from '~/hooks/use-now'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { ReadableStore } from '~/lib/store'
import type { DashboardFilter, FilterValues, WidgetData, WidgetDef } from '~/lib/engine'
import { timeAgo } from '~/lib/format'
import { cn } from '~/lib/cn'

interface WidgetMenuProps {
  dashboardId: string
  widget: WidgetDef
  filters: DashboardFilter[]
  filterStateStore: ReadableStore<FilterValues>
  dependencies: string[]
  result: WidgetData['result'] | undefined
  computedAt?: string | null
  viewAsTable?: boolean
  onToggleViewAsTable?: () => void
  pivotDisplay?: PivotDisplayMode
  onPivotDisplayChange?: (mode: PivotDisplayMode) => void
  canSearchRows?: boolean
  onToggleSearchRows?: () => void
  onCopyImage?: () => void
  onDownloadCsv?: () => void
  onNavigate: (target: DrillTarget) => void
  onExplore: () => void
  className?: string
}

function UpdatedFooter({ computedAt }: { computedAt: string }) {
  const now = useNow()
  return (
    <>
      <DropdownMenuSeparator />
      <div data-widget-updated="" className={cn(MENU_LABEL, 'select-none')}>
        Updated {timeAgo(computedAt, now, 'narrow')}
      </div>
    </>
  )
}

function PivotDisplaySubmenu({
  value,
  onChange,
}: {
  value: PivotDisplayMode
  onChange: (mode: PivotDisplayMode) => void
}) {
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <PercentIcon />
        Display
      </DropdownMenuSubTrigger>
      <DropdownMenuSubContent>
        <DropdownMenuRadioGroup value={value} onValueChange={(next) => onChange(next as PivotDisplayMode)}>
          {PIVOT_DISPLAY_OPTIONS.map((option) => (
            <DropdownMenuRadioItem key={option.mode} value={option.mode}>
              {option.label}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuSubContent>
    </DropdownMenuSub>
  )
}

function TableViewToggleItem({
  disabled,
  viewAsTable,
  onToggle,
}: {
  disabled: boolean
  viewAsTable: boolean
  onToggle: () => void
}) {
  return (
    <DropdownMenuItem disabled={disabled} onClick={onToggle}>
      {viewAsTable ? <BarChartIcon /> : <TableIcon />}
      {viewAsTable ? 'View as chart' : 'View as table'}
    </DropdownMenuItem>
  )
}

function ViewModeItems({
  result,
  viewAsTable,
  onToggleViewAsTable,
  pivotDisplay,
  onPivotDisplayChange,
  canSearchRows,
  onToggleSearchRows,
}: Pick<
  WidgetMenuProps,
  | 'result'
  | 'viewAsTable'
  | 'onToggleViewAsTable'
  | 'pivotDisplay'
  | 'onPivotDisplayChange'
  | 'canSearchRows'
  | 'onToggleSearchRows'
>) {
  const showTableToggle = onToggleViewAsTable !== undefined
  const showSearch = Boolean(canSearchRows && onToggleSearchRows)
  const showPivotDisplay = pivotDisplay !== undefined && onPivotDisplayChange !== undefined
  if (!showTableToggle && !showSearch && !showPivotDisplay) return null

  return (
    <>
      {showTableToggle && (
        <TableViewToggleItem
          disabled={!result}
          viewAsTable={Boolean(viewAsTable)}
          onToggle={onToggleViewAsTable}
        />
      )}
      {showSearch && (
        <DropdownMenuItem onClick={onToggleSearchRows}>
          <SearchIcon />
          Search rows
        </DropdownMenuItem>
      )}
      {showPivotDisplay && <PivotDisplaySubmenu value={pivotDisplay} onChange={onPivotDisplayChange} />}
      <DropdownMenuSeparator />
    </>
  )
}

export function WidgetMenu({
  dashboardId,
  widget,
  filters,
  filterStateStore,
  dependencies,
  result,
  computedAt,
  viewAsTable = false,
  onToggleViewAsTable,
  pivotDisplay,
  onPivotDisplayChange,
  canSearchRows = false,
  onToggleSearchRows,
  onCopyImage,
  onDownloadCsv,
  onNavigate,
  onExplore,
  className,
}: WidgetMenuProps) {
  const sqlDialog = useLocalStore(createSqlDialogStore)
  const sqlOpen = useStore(sqlDialog)
  const menuFreeze = useLocalStore(createWidgetMenuFreezeStore)
  const frozen = useStore(menuFreeze)
  const currentSnapshot = {
    viewAsTable,
    canSearchRows,
    hasCopyImage: onCopyImage !== undefined,
  }
  const shown = frozen ?? currentSnapshot
  const toggleViewAsTable = onToggleViewAsTable
    ? () => {
        menuFreeze.freeze(currentSnapshot)
        onToggleViewAsTable()
      }
    : undefined

  function copyData() {
    if (!result) return
    void navigator.clipboard.writeText(widgetDataText(widget, result)).then(
      () => toast({ title: 'Copied', type: 'success' }),
      () => toast({ title: "Couldn't copy to the clipboard", type: 'error' }),
    )
  }

  return (
    <>
      <DropdownMenu
        onOpenChange={(next) => {
          if (next) menuFreeze.release()
        }}
        onOpenChangeComplete={(next) => {
          if (!next) menuFreeze.release()
        }}
      >
        <DropdownMenuTrigger
          render={
            <Button
              variant="ghost"
              size="icon-xs"
              aria-label={`Actions for ${widget.title}`}
              tooltip="Actions"
              className={className}
            />
          }
        >
          <EllipsisIcon />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-auto min-w-44">
          <DropdownMenuItem onClick={onExplore}>
            <ExpandIcon />
            Explore
          </DropdownMenuItem>
          <ViewModeItems
            result={result}
            viewAsTable={shown.viewAsTable}
            onToggleViewAsTable={toggleViewAsTable}
            pivotDisplay={pivotDisplay}
            onPivotDisplayChange={onPivotDisplayChange}
            canSearchRows={shown.canSearchRows}
            onToggleSearchRows={onToggleSearchRows}
          />
          <DropdownMenuItem onClick={sqlDialog.open}>
            <SqlIcon />
            View SQL
          </DropdownMenuItem>
          <DropdownMenuItem disabled={!result} onClick={copyData}>
            <CopyIcon />
            Copy data
          </DropdownMenuItem>
          {shown.hasCopyImage && (
            <DropdownMenuItem disabled={!result || !onCopyImage} onClick={onCopyImage}>
              <ImageIcon />
              Copy image
            </DropdownMenuItem>
          )}
          {onDownloadCsv && (
            <DropdownMenuItem disabled={!result} onClick={onDownloadCsv}>
              <DownloadIcon />
              Download CSV
            </DropdownMenuItem>
          )}
          {computedAt && <UpdatedFooter computedAt={computedAt} />}
        </DropdownMenuContent>
      </DropdownMenu>
      {sqlOpen && (
        <WidgetSqlDialog
          open
          onOpenChange={sqlDialog.setOpen}
          dashboardId={dashboardId}
          widget={widget}
          filters={filters}
          filterStateStore={filterStateStore}
          dependencies={dependencies}
          onNavigate={onNavigate}
        />
      )}
    </>
  )
}
