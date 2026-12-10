import { SwatchPicker, type SwatchOption } from '~/components/ui/swatch'
import { asArray, effectiveSeries } from '~/features/dashboard/widgets/chart-series'
import { paletteScope } from '~/features/dashboard/widgets/palettes'
import { resolvedWidget } from '~/features/dashboard/widgets/resolved-widget'
import { distinctSeriesValues } from '~/features/dashboard/widgets/synced-colors'
import {
  PalettePicker,
  paletteOf,
  palettePatch,
  sliceCount,
} from '~/features/dashboard-editor/settings/palette-picker'
import { SettingRow, SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import type { WidgetData, WidgetDef } from '~/lib/engine'
import { humanize } from '~/lib/format'

type ChartColor = `chart-${1 | 2 | 3 | 4 | 5}`

interface ColorEntry {
  key: string
  label: string
}

const SWATCHES: SwatchOption<ChartColor>[] = ([1, 2, 3, 4, 5] as const).map((n) => ({
  value: `chart-${n}`,
  color: `var(--chart-${n})`,
  name: `Color ${n}`,
}))

const SERIES_CHART_TYPES = new Set<WidgetDef['type']>(['bar', 'line', 'area', 'scatter'])

function wideColorColumns(widget: WidgetDef, columns: readonly { name: string }[]): string[] {
  const named = asArray(widget.y)
  if (named.length > 0) return named
  const x = widget.x ?? columns[0]?.name
  return columns.map((column) => column.name).filter((name) => name !== x)
}

function seriesColorEntries(keys: readonly string[], columns: WidgetDef['columns']): ColorEntry[] {
  return keys.map((key) => ({ key, label: columns?.[key]?.label ?? key }))
}

function wideColorEntries(
  widget: WidgetDef,
  columns: readonly { name: string }[],
  config: WidgetDef['columns'],
): ColorEntry[] {
  return wideColorColumns(widget, columns).map((key) => ({
    key,
    label: config?.[key]?.label ?? humanize(key),
  }))
}

function pieColorEntries(widget: WidgetDef, resolved: WidgetDef, data: WidgetData | undefined): ColorEntry[] {
  const result = data?.result
  const x = resolved.x ?? result?.columns[0]?.name
  return seriesColorEntries(distinctSeriesValues(result, x), widget.columns)
}

function seriesChartEntries(
  widget: WidgetDef,
  resolved: WidgetDef,
  data: WidgetData | undefined,
): ColorEntry[] {
  const result = data?.result
  const activeSeries = effectiveSeries(resolved, data?.breakdown ?? null)
  if (activeSeries) {
    return seriesColorEntries(distinctSeriesValues(result, activeSeries), widget.columns)
  }
  return wideColorEntries(resolved, result?.columns ?? [], widget.columns)
}

function colorEntries(widget: WidgetDef, data: WidgetData | undefined): ColorEntry[] {
  const resolved = resolvedWidget(widget, data)
  if (resolved.type === 'pie') return pieColorEntries(widget, resolved, data)
  if (!SERIES_CHART_TYPES.has(resolved.type)) return []
  return seriesChartEntries(widget, resolved, data)
}

export function ColorsSection({ widget, data, set, syncedColors }: WidgetSectionProps) {
  const entries = colorEntries(widget, data)
  return (
    <SettingsSection
      title="Colors"
      description="The colors of every mark in this widget, in both appearances. Tonal sets are one hue: for one series or a stack."
    >
      <PalettePicker
        value={paletteOf(widget)}
        onValueChange={(palette) => set(palettePatch(palette, widget))}
        slices={sliceCount(widget, data)}
      />
      {entries.length > 0 && (
        <div {...paletteScope(widget.palette)} className="flex flex-col gap-3">
          {entries.map(({ key, label }, index) => {
            const own = widget.columns?.[key]?.color
            const current =
              own ?? syncedColors?.get(key) ?? (index < SWATCHES.length ? `chart-${index + 1}` : undefined)
            return (
              <SettingRow key={key} label={label}>
                <SwatchPicker<ChartColor>
                  aria-label={`${label} color`}
                  value={SWATCHES.find((swatch) => swatch.value === current)?.value}
                  colors={SWATCHES}
                  onValueChange={(color) =>
                    set({ columns: { ...widget.columns, [key]: { ...widget.columns?.[key], color } } })
                  }
                />
              </SettingRow>
            )
          })}
        </div>
      )}
    </SettingsSection>
  )
}
