import { ChipGroup, type ChipOption } from '~/components/ui/chip-group'
import { Input } from '~/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { columnProblem, type ColumnProblem } from '~/features/dashboard-editor/table/cell-rules'
import { NumberControls } from '~/features/dashboard-editor/settings/number-controls'
import {
  ownNumbers,
  widgetNumbers,
  withColumnNumbers,
} from '~/features/dashboard-editor/settings/number-options'
import { ProblemText, RulesEditor } from '~/features/dashboard-editor/table/rules-editor'
import { SettingRow, SettingsField } from '~/features/dashboard-editor/settings/settings-section'
import { withColumn } from '~/features/dashboard-editor/table/table-columns'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { asArray } from '~/features/dashboard/widgets/chart-series'
import { printStyle } from '~/features/dashboard/widgets/print-style'
import { canSparklineColumn } from '~/features/dashboard/widgets/table-sparkline'
import type { TableStyle, TableTotal, WidgetData } from '~/lib/engine'
import { humanize } from '~/lib/format'

export type ResultColumn = NonNullable<WidgetData['result']>['columns'][number]

const NUMERIC_STYLES: ChipOption<TableStyle | 'none'>[] = [
  { value: 'none', label: 'None' },
  { value: 'heat', label: 'Scale', tooltip: 'A color scale behind each cell' },
  { value: 'bar', label: 'Bar', tooltip: 'A bar behind each value' },
]

const SPARKLINE_STYLE_OPTION: ChipOption<TableStyle | 'none'> = {
  value: 'sparkline',
  label: 'Sparkline',
  tooltip: 'Draw a mini trend line from the values',
}

const SPARKLINE_DISPLAY: ChipOption<'text' | 'sparkline'>[] = [
  { value: 'text', label: 'Text' },
  { value: 'sparkline', label: 'Sparkline', tooltip: 'Draw a mini trend line from the values' },
]

const TOTAL_OPTIONS: { value: TableTotal; label: string }[] = [
  { value: 'sum', label: 'Sum' },
  { value: 'avg', label: 'Average' },
  { value: 'min', label: 'Min' },
  { value: 'max', label: 'Max' },
  { value: 'count', label: 'Count' },
  { value: 'none', label: 'None' },
]

function ColumnTotalRow({
  widget,
  name,
  inherits,
  set,
}: Pick<WidgetSectionProps, 'widget' | 'set'> & { name: string; inherits: boolean }) {
  const defaultTotal: TableTotal =
    printStyle(widget, name, { inherit: inherits }).format === 'percent' ? 'none' : 'sum'
  const current = widget.columns?.[name]?.total ?? defaultTotal
  return (
    <SettingRow label="Total">
      <Select
        items={TOTAL_OPTIONS}
        value={current}
        onValueChange={(next) => {
          if (next === null) return
          set({
            columns: withColumn(widget.columns, name, {
              total: next === defaultTotal ? undefined : next,
            }),
          })
        }}
      >
        <SelectTrigger aria-label="Total" className="w-36">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {TOTAL_OPTIONS.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  )
}

function NumericColumnSettings({
  widget,
  name,
  problem,
  mergeKey,
  set,
}: Pick<WidgetSectionProps, 'widget' | 'set'> & {
  name: string
  problem: ColumnProblem | null
  mergeKey: string
}) {
  const config = widget.columns?.[name] ?? {}
  const inherits = asArray(widget.y).includes(name)
  const shadingOptions =
    config.style === 'sparkline' ? [...NUMERIC_STYLES, SPARKLINE_STYLE_OPTION] : NUMERIC_STYLES
  return (
    <>
      <NumberControls
        value={ownNumbers(widget.columns, name)}
        inherited={inherits ? widgetNumbers(widget) : undefined}
        onChange={(next, options) => set({ columns: withColumnNumbers(widget.columns, name, next) }, options)}
        mergeKey={mergeKey}
      />
      {widget.totals && <ColumnTotalRow widget={widget} name={name} inherits={inherits} set={set} />}
      <SettingsField label="Shading">
        <ChipGroup
          fill
          aria-label="Shading"
          value={config.style ?? 'none'}
          options={shadingOptions}
          onValueChange={(style) =>
            set({
              columns: withColumn(widget.columns, name, { style: style === 'none' ? undefined : style }),
            })
          }
        />
      </SettingsField>
      <RulesEditor
        rules={config.rules ?? []}
        problem={problem}
        onChange={(rules, options) =>
          set(
            {
              columns: withColumn(widget.columns, name, { rules: rules.length > 0 ? rules : undefined }),
            },
            options,
          )
        }
        mergeKey={mergeKey}
      />
    </>
  )
}

function SparklineDisplayField({
  widget,
  name,
  style,
  set,
}: Pick<WidgetSectionProps, 'widget' | 'set'> & { name: string; style: TableStyle | undefined }) {
  return (
    <SettingsField label="Display">
      <ChipGroup
        fill
        aria-label="Display"
        value={style === 'sparkline' ? 'sparkline' : 'text'}
        options={SPARKLINE_DISPLAY}
        onValueChange={(display) =>
          set({
            columns: withColumn(widget.columns, name, {
              style: display === 'sparkline' ? 'sparkline' : undefined,
            }),
          })
        }
      />
    </SettingsField>
  )
}

interface ColumnSettingsProps extends Pick<WidgetSectionProps, 'widget' | 'set'> {
  column: ResultColumn
  rows?: readonly Record<string, unknown>[]
  error: string | null | undefined
}

export function ColumnSettings({ widget, column, rows = [], error, set }: ColumnSettingsProps) {
  const { name } = column
  const config = widget.columns?.[name] ?? {}
  const problem = columnProblem(error, name)
  const mergeKey = `${widget.id}.columns.${name}`
  const isNumeric = column.kind === 'number'
  const sparklineEligible = !isNumeric && canSparklineColumn(column, config.style, rows)

  return (
    <div className="flex flex-col gap-4">
      <SettingRow label="Label">
        <Input
          aria-label="Label"
          className="w-36"
          placeholder={humanize(name)}
          value={config.label ?? ''}
          onChange={(event) =>
            set(
              { columns: withColumn(widget.columns, name, { label: event.target.value || undefined }) },
              { merge: `${mergeKey}.label` },
            )
          }
        />
      </SettingRow>
      {isNumeric ? (
        <NumericColumnSettings widget={widget} name={name} problem={problem} mergeKey={mergeKey} set={set} />
      ) : (
        <>
          {sparklineEligible && (
            <SparklineDisplayField widget={widget} name={name} style={config.style} set={set} />
          )}
          {problem && <ProblemText message={problem.message} />}
        </>
      )}
    </div>
  )
}
