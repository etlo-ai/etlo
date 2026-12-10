import { DataGrid } from '~/components/data-grid'
import { Section } from '~/components/section'
import { Panel } from '~/components/ui/panel'
import { mappedHighlightStore, type ExploreHoverState } from '~/features/explore/explore-hover-store'
import { resultGrid } from '~/features/explore/result-grid'
import { createRowsBehindStore } from '~/features/explore/rows-behind-store'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { ExploreData, WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'
import type { ReadableStore } from '~/lib/store'

const FRAME = 'max-h-[34rem] overflow-auto [&_tbody_tr:last-child_td]:border-b-0'
const EMBEDDED_FRAME = 'h-full overflow-auto [&_tbody_tr:last-child_td]:border-b-0'

interface ResultTableProps {
  widget: WidgetDef
  data: ExploreData
  currency: string | undefined
  hoverStore?: ReadableStore<ExploreHoverState | null>
  onHoverRow?: (rowIndex: number | null) => void
}

function useExploreResultGrid(widget: WidgetDef, data: ExploreData, currency: string | undefined) {
  const store = useLocalStore(createRowsBehindStore)
  const { sort, hidden } = useStore(store).grid
  const result = data.widget.result
  if (!result) return null
  const grid = resultGrid({
    widget,
    result,
    breakdown: data.breakdown,
    grain: data.widget.grain,
    currency,
    sort,
    comparisonData: data.comparisonData,
    calculation: data.calculation,
    rawSeries: data.rawSeries,
  })
  return { store, sort, hidden, grid }
}

export function ExploreResultGrid({ widget, data, currency, hoverStore, onHoverRow }: ResultTableProps) {
  const prepared = useExploreResultGrid(widget, data, currency)
  if (!prepared) return null
  const { store, sort, hidden, grid } = prepared
  const highlightedRowStore = mappedHighlightStore(hoverStore, grid.rowIndices)
  const handleHoverRow = onHoverRow
    ? (tableRowIndex: number | null) =>
        onHoverRow(tableRowIndex === null ? null : (grid.rowIndices[tableRowIndex] ?? null))
    : undefined
  return (
    <div className={EMBEDDED_FRAME}>
      <DataGrid
        columns={grid.columns}
        rows={grid.rows}
        offset={0}
        fill={false}
        sort={sort}
        onSortChange={(next) => store.report({ type: 'sort-changed', sort: next })}
        hidden={hidden}
        onHiddenChange={(next) => store.report({ type: 'columns-hidden', hidden: next })}
        cellNotes={grid.cellNotes}
        highlightedRowStore={highlightedRowStore}
        onHoverRow={handleHoverRow}
      />
    </div>
  )
}

export function ResultTable({ widget, data, currency, hoverStore, onHoverRow }: ResultTableProps) {
  const prepared = useExploreResultGrid(widget, data, currency)
  if (!prepared || widget.type === 'table') return null
  const { store, sort, hidden, grid } = prepared
  const highlightedRowStore = mappedHighlightStore(hoverStore, grid.rowIndices)
  const handleHoverRow = onHoverRow
    ? (tableRowIndex: number | null) =>
        onHoverRow(tableRowIndex === null ? null : (grid.rowIndices[tableRowIndex] ?? null))
    : undefined
  return (
    <div data-slot="explore-result">
      <Section
        title="Result"
        description={`${formatValue(grid.rows.length)} ${grid.rows.length === 1 ? 'row' : 'rows'}`}
      >
        <Panel className={FRAME}>
          <DataGrid
            columns={grid.columns}
            rows={grid.rows}
            offset={0}
            fill={false}
            sort={sort}
            onSortChange={(next) => store.report({ type: 'sort-changed', sort: next })}
            hidden={hidden}
            onHiddenChange={(next) => store.report({ type: 'columns-hidden', hidden: next })}
            cellNotes={grid.cellNotes}
            highlightedRowStore={highlightedRowStore}
            onHoverRow={handleHoverRow}
          />
        </Panel>
      </Section>
    </div>
  )
}
