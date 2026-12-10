import { useId } from 'react'
import { Button } from '~/components/ui/button'
import { Input } from '~/components/ui/input'
import { Switch } from '~/components/ui/switch'
import {
  completePeriodsProblem,
  offersCompletePeriods,
  offersTopRows,
  parseLimit,
  toggleIgnoredFilter,
  topRowsProblem,
  widgetReadableFilters,
} from '~/features/dashboard-editor/settings/behaviour-settings'
import {
  SettingRow,
  SettingsSection,
  SettingsSections,
  useTypedText,
} from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import type { DashboardFilter } from '~/lib/engine'

interface BehaviourTabProps extends WidgetSectionProps {
  filters: readonly DashboardFilter[]
  onSelectFilter: (id: string) => void
}

export function BehaviourTab({ filters, onSelectFilter, ...props }: BehaviourTabProps) {
  return (
    <SettingsSections>
      <FiltersSection {...props} filters={filters} onSelectFilter={onSelectFilter} />
      {offersCompletePeriods(props.widget, props.data) && <TimeSection {...props} />}
      {offersTopRows(props.widget, props.data) && <RowsSection {...props} />}
    </SettingsSections>
  )
}

function FilterIgnoreRow({
  filter,
  ignored,
  onSelect,
  onToggle,
}: {
  filter: DashboardFilter
  ignored: boolean
  onSelect: () => void
  onToggle: (ignore: boolean) => void
}) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="flex min-w-0 items-center gap-2">
        <Button
          variant="secondary"
          size="sm"
          aria-label={`Open the ${filter.label} filter`}
          onClick={onSelect}
        >
          {filter.label}
        </Button>
        {ignored && <span className="text-muted-foreground text-xs">Fixed</span>}
      </div>
      <Switch aria-label={`Ignore ${filter.label}`} checked={ignored} onCheckedChange={onToggle} />
    </div>
  )
}

function FiltersSection({ widget, data, set, filters, onSelectFilter }: BehaviourTabProps) {
  const id = useId()
  const ignoresAll = widget.ignoresFilters === true
  const ignoredIds = Array.isArray(widget.ignoresFilters) ? widget.ignoresFilters : []
  const reads = widgetReadableFilters(widget, data, filters)
  return (
    <SettingsSection title="Filters" description="The dashboard filters this widget's query reads.">
      <SettingRow
        label="Ignore all filters"
        description="Always show the defaults, for a benchmark or an all-time total."
        htmlFor={id}
      >
        <Switch
          id={id}
          checked={ignoresAll}
          onCheckedChange={(checked) => set({ ignoresFilters: checked || undefined })}
        />
      </SettingRow>
      {ignoresAll ? (
        <span className="text-muted-foreground text-ui">None: it shows every filter's default</span>
      ) : reads.length === 0 ? (
        <span className="text-muted-foreground text-ui">None</span>
      ) : (
        <div className="flex flex-col gap-2">
          {reads.map((filter) => (
            <FilterIgnoreRow
              key={filter.id}
              filter={filter}
              ignored={ignoredIds.includes(filter.id)}
              onSelect={() => onSelectFilter(filter.id)}
              onToggle={(ignore) =>
                set({ ignoresFilters: toggleIgnoredFilter(widget.ignoresFilters, filter.id, ignore) })
              }
            />
          ))}
        </div>
      )}
    </SettingsSection>
  )
}

function TimeSection({ widget, data, set }: WidgetSectionProps) {
  const id = useId()
  const problem = completePeriodsProblem(widget, data)
  return (
    <SettingsSection title="Time">
      <SettingRow
        label="Hide unfinished period"
        description={problem ?? "Drop the period still running until it's over, so it doesn't read as a dip."}
        htmlFor={id}
      >
        <Switch
          id={id}
          checked={widget.completePeriodsOnly === true}
          disabled={problem !== null}
          onCheckedChange={(checked) => set({ completePeriodsOnly: checked || undefined })}
        />
      </SettingRow>
    </SettingsSection>
  )
}

function RowsSection({ widget, set }: WidgetSectionProps) {
  const id = useId()
  const problem = topRowsProblem(widget)
  return (
    <SettingsSection title="Rows">
      <SettingRow
        label="Top rows"
        description={problem ?? `Keep the largest; the rest add up to “Other”.`}
        htmlFor={id}
      >
        <TopRowsInput
          id={id}
          value={widget.limit}
          disabled={problem !== null}
          onChange={(limit) => set({ limit }, { merge: `${widget.id}.limit` })}
        />
      </SettingRow>
    </SettingsSection>
  )
}

function limitText(value: number | undefined) {
  return value === undefined ? '' : String(value)
}

function TopRowsInput({
  id,
  value,
  disabled,
  onChange,
}: {
  id: string
  value: number | undefined
  disabled: boolean
  onChange: (limit: number | undefined) => void
}) {
  const committed = limitText(value)
  const [text, typeText] = useTypedText(committed, committed)
  return (
    <Input
      id={id}
      type="number"
      inputMode="numeric"
      min={1}
      step={1}
      placeholder="All"
      disabled={disabled}
      className="w-20"
      value={text}
      onChange={(event) => {
        const limit = parseLimit(event.target.value)
        typeText(event.target.value, limit === null ? undefined : limitText(limit))
        if (limit !== null) onChange(limit)
      }}
    />
  )
}
