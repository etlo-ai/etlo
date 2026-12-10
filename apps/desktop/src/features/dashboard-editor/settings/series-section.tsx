import { ChipGroup } from '~/components/ui/chip-group'
import { Input } from '~/components/ui/input'
import { Switch } from '~/components/ui/switch'
import {
  seriesEntries,
  withColumnLabel,
  withSeriesCombo,
  withSeriesDashed,
  type ComboMark,
  type SeriesEntry,
} from '~/features/dashboard-editor/settings/series-settings'
import { SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import type { WidgetDef, WidgetType } from '~/lib/engine'

const MARK_OPTIONS: { value: ComboMark; label: string }[] = [
  { value: 'bar', label: 'Bar' },
  { value: 'line', label: 'Line' },
]

const AXIS_OPTIONS: { value: 'left' | 'right'; label: string }[] = [
  { value: 'left', label: 'Left axis' },
  { value: 'right', label: 'Right axis' },
]

interface SectionHeading {
  title: string
  description: string
}

const OWN_HEADING: Partial<Record<WidgetType, SectionHeading>> = {
  scatter: {
    title: 'Labels',
    description: 'Rename the axes, bubble size and series in axis titles, legends and tooltips.',
  },
  cohort: { title: 'Periods', description: 'Rename the period columns.' },
  pie: { title: 'Slices', description: 'Rename the slices in the legend and tooltips.' },
  funnel: { title: 'Steps', description: 'Rename the steps on the funnel and in tooltips.' },
  waterfall: { title: 'Steps', description: 'Rename the steps under the bars and in tooltips.' },
}

function sectionHeading(widget: WidgetDef, entries: SeriesEntry[]): SectionHeading {
  const own = OWN_HEADING[widget.type]
  if (own) return own
  const hasCombo = entries.some((entry) => entry.combo !== null)
  const title = widget.type === 'pivot' ? 'Columns' : hasCombo || entries.length > 1 ? 'Series' : 'Label'
  const description = hasCombo
    ? 'Rename series, mix bars and lines, or put a series on a right axis.'
    : 'Rename how values appear in legends and tooltips.'
  return { title, description }
}

export function SeriesSection({ widget, data, set }: WidgetSectionProps) {
  const entries = seriesEntries(widget, data?.result)
  if (entries.length === 0) return null
  const resultColumns = data?.result?.columns ?? []
  const heading = sectionHeading(widget, entries)

  return (
    <SettingsSection title={heading.title} description={heading.description}>
      <div className="flex flex-col gap-3">
        {entries.map((entry) => (
          <SeriesRow
            key={entry.key}
            entry={entry}
            onLabel={(value) =>
              set(
                { columns: withColumnLabel(widget.columns, entry.key, value) },
                { merge: `${widget.id}.columns.${entry.key}.label` },
              )
            }
            onCombo={(patch) => set(withSeriesCombo(widget, resultColumns, entry.key, patch))}
            onDashed={(dashed) => set({ columns: withSeriesDashed(widget.columns, entry.key, dashed) })}
          />
        ))}
      </div>
    </SettingsSection>
  )
}

interface SeriesRowProps {
  entry: SeriesEntry
  onLabel: (value: string) => void
  onCombo: (patch: { mark?: ComboMark; axis?: 'left' | 'right' }) => void
  onDashed: (dashed: boolean) => void
}

function SeriesRow({ entry, onLabel, onCombo, onDashed }: SeriesRowProps) {
  return (
    <div className="flex flex-col gap-2">
      <Input
        aria-label={`${entry.placeholder} label`}
        placeholder={entry.placeholder}
        value={entry.label}
        onChange={(event) => onLabel(event.target.value)}
      />
      {entry.combo && (
        <div className="grid grid-cols-2 gap-2">
          <ChipGroup<ComboMark>
            aria-label={`${entry.placeholder} mark`}
            fill
            value={entry.combo.mark}
            options={MARK_OPTIONS}
            onValueChange={(mark) => onCombo({ mark })}
          />
          <ChipGroup<'left' | 'right'>
            aria-label={`${entry.placeholder} axis`}
            fill
            value={entry.combo.axis}
            options={AXIS_OPTIONS}
            onValueChange={(axis) => onCombo({ axis })}
          />
        </div>
      )}
      {entry.dashed !== null && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground text-xs">Dashed line</span>
          <Switch
            aria-label={`${entry.placeholder} dashed`}
            checked={entry.dashed}
            onCheckedChange={onDashed}
          />
        </div>
      )}
    </div>
  )
}
