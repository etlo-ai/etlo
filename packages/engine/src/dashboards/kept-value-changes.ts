import { hasModelCheckChanges } from '../shared/check-diff.ts'
import type { ModelCheckChanges } from '../shared/model-checks.ts'
import type { ColumnConfig, DashboardDef, WidgetDef, WidgetType } from '../shared/types.ts'
import { queryBlocks } from './layout.ts'
import type { ResultChange } from './result-comparison.ts'
import type { ValueChanges } from './value-changes.ts'

type ColumnFormat = Pick<ColumnConfig, 'format' | 'decimals' | 'compact' | 'unit'>

type ValuesChange = Extract<ResultChange, { kind: 'values' }>
type RowsChange = Extract<ResultChange, { kind: 'rows' }>
type ShapeChange = Extract<ResultChange, { kind: 'order' | 'columns' }>

type KeptColumnValueChange = ValuesChange['columns'][number] & { format: ColumnFormat }

type WidgetValueChange = ValueChanges['changed'][number]

type WidgetChange = WidgetValueChange['changes'][number]

type OutcomeChange = Extract<WidgetChange, { kind: 'fails' | 'works-again' }>

type KeptWidgetChange =
  | { kind: 'values'; columns: KeptColumnValueChange[] }
  | Omit<RowsChange, 'differing'>
  | ShapeChange
  | OutcomeChange

type KeptWidgetValueChange = Omit<WidgetValueChange, 'changes'> &
  Pick<DashboardDef, 'currency'> & {
    changes: KeptWidgetChange[]
    widgetType: WidgetType | null
    lowerIsBetter: boolean
  }

export type KeptValueChanges = Omit<ValueChanges, 'changed'> & {
  changed: KeptWidgetValueChange[]
  checkChanges?: ModelCheckChanges
}

export type TurnValueChanges = { kind: 'nothing-to-show' } | { kind: 'kept'; changes: KeptValueChanges }

export const MAX_KEPT_WIDGETS = 200

const definedOnly = (format: ColumnFormat): ColumnFormat =>
  Object.fromEntries(Object.entries(format).filter(([, value]) => value !== undefined))

function columnFormat(widget: WidgetDef | undefined, column: string): ColumnFormat {
  if (!widget) return {}
  const own = widget.columns?.[column] ?? {}
  return definedOnly({
    format: own.format ?? widget.format,
    decimals: own.decimals ?? widget.decimals,
    compact: own.compact ?? widget.compact,
    unit: own.unit ?? widget.unit,
  })
}

function keptChange(change: WidgetChange, widget: WidgetDef | undefined): KeptWidgetChange {
  switch (change.kind) {
    case 'rows': {
      const { differing: _differing, ...counted } = change
      return counted
    }
    case 'values': {
      const columns = change.columns.map((value) => ({
        ...value,
        format: columnFormat(widget, value.column),
      }))
      return { kind: 'values', columns }
    }
    case 'order':
    case 'columns':
    case 'fails':
    case 'works-again':
      return change
  }
}

export function keptValueChanges(
  changes: ValueChanges,
  dashboards: DashboardDef[],
  checkChanges?: ModelCheckChanges,
): KeptValueChanges {
  const byId = new Map(dashboards.map((dashboard) => [dashboard.id, dashboard]))
  const changed = changes.changed.map((widgetChange): KeptWidgetValueChange => {
    const dashboard = byId.get(widgetChange.dashboard.id)
    const widget = dashboard && queryBlocks(dashboard).find((block) => block.id === widgetChange.widget.id)
    return {
      ...widgetChange,
      currency: dashboard?.currency,
      widgetType: widget?.type ?? null,
      lowerIsBetter: widget?.lowerIsBetter ?? false,
      changes: widgetChange.changes.map((change) => keptChange(change, widget)),
    }
  })
  return {
    ...changes,
    changed,
    ...(checkChanges && hasModelCheckChanges(checkChanges) ? { checkChanges } : {}),
  }
}
