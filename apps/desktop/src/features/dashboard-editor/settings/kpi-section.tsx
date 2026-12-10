import { Input } from '~/components/ui/input'
import { Switch } from '~/components/ui/switch'
import { comparisonLabel } from '~/features/dashboard/filters/comparison-label'
import { parseGoal, queryGoal } from '~/features/dashboard-editor/settings/kpi-goal'
import { withColumnLabel } from '~/features/dashboard-editor/settings/series-settings'
import {
  SettingRow,
  SettingsSection,
  useTypedText,
} from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { labelStyle, printStyle } from '~/features/dashboard/widgets/print-style'
import type { WidgetDef } from '~/lib/engine'
import { formatValue } from '~/lib/format'

function showsComparisonLabel(widget: WidgetDef, data: WidgetSectionProps['data']) {
  if (widget.columns?.previous?.label !== undefined) return true
  return data?.result?.columns.some((column) => column.name === 'previous') === true
}

function ComparisonLabelRow({ widget, data, set }: WidgetSectionProps) {
  return (
    <SettingRow label="Comparison label" description="Shown next to the change badge.">
      <Input
        aria-label="Comparison label"
        className="w-36"
        placeholder={comparisonLabel(data?.comparison ?? null) ?? 'vs previous'}
        value={widget.columns?.previous?.label ?? ''}
        onChange={(event) =>
          set(
            { columns: withColumnLabel(widget.columns, 'previous', event.target.value) },
            { merge: `${widget.id}.columns.previous.label` },
          )
        }
      />
    </SettingRow>
  )
}

export function KpiSection({ widget, data, set }: WidgetSectionProps) {
  if (widget.type !== 'kpi') return null
  return (
    <SettingsSection title="Trend and comparison">
      <GoalRow widget={widget} data={data} set={set} />
      <SettingRow label="Lower is better" description="A fall shows green, for costs and churn.">
        <Switch
          aria-label="Lower is better"
          checked={Boolean(widget.lowerIsBetter)}
          onCheckedChange={(lowerIsBetter) => set({ lowerIsBetter: lowerIsBetter || undefined })}
        />
      </SettingRow>
      {showsComparisonLabel(widget, data) && <ComparisonLabelRow widget={widget} data={data} set={set} />}
    </SettingsSection>
  )
}

function goalDescription(widget: WidgetDef, fromQuery: { value: unknown } | null) {
  if (!fromQuery) return 'Draws progress towards it under the number.'
  if (fromQuery.value === null) return 'The query’s goal column is empty, so this one is used.'
  const now = formatValue(fromQuery.value, labelStyle(printStyle(widget, 'value')))
  return `The query’s goal column wins (${now} now); this one stands in where it is empty.`
}

function goalText(value: number | undefined) {
  return value === undefined ? '' : String(value)
}

function GoalRow({ widget, data, set }: WidgetSectionProps) {
  const committed = goalText(widget.goal)
  const [text, typeText, clearText] = useTypedText(committed, committed)
  const invalid = parseGoal(text) === null
  return (
    <SettingRow
      label="Goal"
      description={
        invalid ? (
          <span className="text-destructive-foreground">A goal is a number above zero.</span>
        ) : (
          goalDescription(widget, queryGoal(data?.result))
        )
      }
    >
      <Input
        aria-label="Goal"
        aria-invalid={invalid || undefined}
        inputMode="decimal"
        className="w-32"
        placeholder="None"
        value={text}
        onChange={(event) => {
          const parsed = parseGoal(event.target.value)
          typeText(event.target.value, parsed ? goalText(parsed.goal) : undefined)
          if (parsed && parsed.goal !== widget.goal) {
            set({ goal: parsed.goal }, { merge: `${widget.id}.goal` })
          }
        }}
        onBlur={clearText}
      />
    </SettingRow>
  )
}
