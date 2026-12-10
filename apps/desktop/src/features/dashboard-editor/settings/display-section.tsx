import { ChipGroup } from '~/components/ui/chip-group'
import { Switch } from '~/components/ui/switch'
import { drawsSeveralSeries, takes } from '~/features/dashboard-editor/settings/chart-style'
import {
  SettingsField,
  SettingRow,
  SettingsSection,
} from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { effectiveSeries, withSeriesInEffect } from '~/features/dashboard/widgets/chart-series'
import { resolvedWidget } from '~/features/dashboard/widgets/resolved-widget'
import { MAX_POINT_LABELS } from '~/features/dashboard/widgets/scatter'
import type { LegendPosition, MissingHandling, WidgetData, WidgetDef } from '~/lib/engine'

type Stacking = 'off' | 'on' | 'percent'
type Direction = 'auto' | NonNullable<WidgetDef['orientation']>
type Curve = NonNullable<WidgetDef['curve']>
type PieStyle = 'donut' | 'pie'

function showStacking(widget: WidgetDef, data: WidgetData | undefined) {
  return (
    takes(widget.type, 'stacked') &&
    (widget.stacked !== undefined || drawsSeveralSeries(widget, data?.result?.columns ?? []))
  )
}

function showLegend(widget: WidgetDef, data: WidgetData | undefined) {
  if (!takes(widget.type, 'legend')) return false
  if (widget.type === 'pie' || widget.legend !== undefined) return true
  const resolved = resolvedWidget(widget, data)
  const breakdown = data?.breakdown ?? null
  const columns = data?.result?.columns ?? []
  return (
    effectiveSeries(resolved, breakdown) !== undefined ||
    drawsSeveralSeries(withSeriesInEffect(resolved, breakdown), columns)
  )
}

function displayRows({ widget, data, set }: WidgetSectionProps) {
  const { type } = widget
  return [
    showStacking(widget, data) && <StackingField key="stacked" widget={widget} set={set} />,
    takes(type, 'orientation') && <DirectionField key="orientation" widget={widget} set={set} />,
    takes(type, 'curve') && <CurveField key="curve" widget={widget} set={set} />,
    takes(type, 'missing') && <MissingField key="missing" widget={widget} set={set} />,
    takes(type, 'donut') && <PieStyleField key="donut" widget={widget} set={set} />,
    showLegend(widget, data) && <LegendField key="legend" widget={widget} set={set} />,
    takes(type, 'labels') && <LabelsRow key="labels" widget={widget} set={set} />,
    takes(type, 'heat') && <HeatRow key="heat" widget={widget} set={set} />,
    takes(type, 'totals') && type !== 'table' && <TotalsRow key="totals" widget={widget} set={set} />,
    takes(type, 'total') && <WaterfallTotalRow key="total" widget={widget} set={set} />,
  ].filter(Boolean)
}

export function DisplaySection(props: WidgetSectionProps) {
  const rows = displayRows(props)
  if (rows.length === 0) return null
  return <SettingsSection title="Display">{rows}</SettingsSection>
}

type FieldProps = Pick<WidgetSectionProps, 'widget' | 'set'>

function StackingField({ widget, set }: FieldProps) {
  const value: Stacking = widget.stacked === 'percent' ? 'percent' : widget.stacked ? 'on' : 'off'
  return (
    <SettingsField label="Stacking">
      <ChipGroup<Stacking>
        aria-label="Stacking"
        fill
        value={value}
        options={[
          { value: 'off', label: 'None' },
          { value: 'on', label: 'Stacked' },
          { value: 'percent', label: '100%' },
        ]}
        onValueChange={(next) =>
          set({ stacked: next === 'percent' ? 'percent' : next === 'on' || undefined })
        }
      />
    </SettingsField>
  )
}

function DirectionField({ widget, set }: FieldProps) {
  return (
    <SettingsField label="Direction">
      <ChipGroup<Direction>
        aria-label="Direction"
        fill
        value={widget.orientation ?? 'auto'}
        options={[
          { value: 'auto', label: 'Auto' },
          { value: 'vertical', label: 'Columns' },
          { value: 'horizontal', label: 'Rows' },
        ]}
        onValueChange={(next) => set({ orientation: next === 'auto' ? undefined : next })}
      />
    </SettingsField>
  )
}

function CurveField({ widget, set }: FieldProps) {
  return (
    <SettingsField label="Line">
      <ChipGroup<Curve>
        aria-label="Line"
        fill
        value={widget.curve ?? 'linear'}
        options={[
          { value: 'linear', label: 'Straight' },
          { value: 'smooth', label: 'Smooth' },
          { value: 'step', label: 'Step' },
        ]}
        onValueChange={(next) => set({ curve: next === 'linear' ? undefined : next })}
      />
    </SettingsField>
  )
}

function LegendField({ widget, set }: FieldProps) {
  return (
    <SettingsField label="Legend">
      <ChipGroup<LegendPosition>
        aria-label="Legend"
        fill
        value={widget.legend ?? 'bottom'}
        options={[
          { value: 'bottom', label: 'Bottom' },
          { value: 'top', label: 'Top' },
          { value: 'right', label: 'Right' },
          { value: 'none', label: 'Off' },
        ]}
        onValueChange={(next) => set({ legend: next === 'bottom' ? undefined : next })}
      />
    </SettingsField>
  )
}

function MissingField({ widget, set }: FieldProps) {
  return (
    <SettingsField label="Missing values">
      <ChipGroup<MissingHandling>
        aria-label="Missing values"
        fill
        value={widget.missing ?? 'gap'}
        options={[
          { value: 'gap', label: 'Gap' },
          { value: 'connect', label: 'Connect' },
          { value: 'zero', label: 'Zero' },
        ]}
        onValueChange={(next) => set({ missing: next === 'gap' ? undefined : next })}
      />
    </SettingsField>
  )
}

function PieStyleField({ widget, set }: FieldProps) {
  return (
    <SettingsField label="Style">
      <ChipGroup<PieStyle>
        aria-label="Style"
        fill
        value={widget.donut === false ? 'pie' : 'donut'}
        options={[
          { value: 'donut', label: 'Donut' },
          { value: 'pie', label: 'Pie' },
        ]}
        onValueChange={(next) => set({ donut: next === 'pie' ? false : undefined })}
      />
    </SettingsField>
  )
}

function labelsDescription(widget: WidgetDef) {
  if (widget.type !== 'scatter') {
    return 'Print each value on the chart when there is room.'
  }
  return widget.label === undefined
    ? 'Set a Point label column in Data to print labels.'
    : `Print each point’s label beside it, for up to ${MAX_POINT_LABELS} points.`
}

function LabelsRow({ widget, set }: FieldProps) {
  return (
    <SettingRow label="Show values" description={labelsDescription(widget)}>
      <Switch
        aria-label="Show values"
        checked={Boolean(widget.labels)}
        onCheckedChange={(labels) => set({ labels: labels || undefined })}
      />
    </SettingRow>
  )
}

function HeatRow({ widget, set }: FieldProps) {
  const onUnlessSet = widget.type === 'cohort'
  return (
    <SettingRow label="Heat scale" description="Shade cells from lowest to highest value.">
      <Switch
        aria-label="Heat scale"
        checked={widget.heat ?? onUnlessSet}
        onCheckedChange={(heat) => set({ heat: heat === onUnlessSet ? undefined : heat })}
      />
    </SettingRow>
  )
}

function TotalsRow({ widget, set }: FieldProps) {
  const cohort = widget.type === 'cohort'
  const label = cohort ? 'Average row' : 'Totals'
  const description = cohort
    ? 'Show each period’s average below the cohorts, weighted by cohort size when there is one.'
    : 'Show a total column and row.'
  return (
    <SettingRow label={label} description={description}>
      <Switch
        aria-label={label}
        checked={widget.totals !== false}
        onCheckedChange={(checked) => set({ totals: checked ? undefined : false })}
      />
    </SettingRow>
  )
}

function WaterfallTotalRow({ widget, set }: FieldProps) {
  return (
    <SettingRow label="Total bar" description="Draw a closing total bar after the last step.">
      <Switch
        aria-label="Total bar"
        checked={widget.total !== false}
        onCheckedChange={(checked) => set({ total: checked ? undefined : false })}
      />
    </SettingRow>
  )
}
