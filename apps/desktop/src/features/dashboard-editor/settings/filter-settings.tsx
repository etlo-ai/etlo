import { ArrowLeftIcon, ArrowRightIcon } from 'lucide-react'
import { ConfirmDeleteDialog } from '~/components/confirm-delete-dialog'
import { Button } from '~/components/ui/button'
import { ChipGroup } from '~/components/ui/chip-group'
import { CodeBlock, CodeBlockContent } from '~/components/ui/code-block'
import { FilterIcon } from '~/components/icons'
import { Input } from '~/components/ui/input'
import { ItemButton } from '~/components/ui/item'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Switch } from '~/components/ui/switch'
import {
  defaultOperatorFor,
  NUMBER_OPERATOR_ITEMS,
  TEXT_OPERATOR_ITEMS,
} from '~/features/dashboard/filters/condition-filter-store'
import { DATE_PRESET_LABELS, dateLabel } from '~/features/dashboard/filters/filter-reading'
import { GRAIN_CHOICES, GRAIN_LABELS } from '~/features/dashboard/filters/grain'
import { withFilterMoved, withoutFilter } from '~/features/dashboard-editor/draft/draft'
import {
  defaultEditorModel,
  defaultFromText,
  filterReaders,
  multiplePatch,
  stopsFilteringNote,
} from '~/features/dashboard-editor/settings/filters'
import {
  HeadingInput,
  PanelHeader,
  SettingRow,
  SettingsSection,
  SettingsSections,
  useTypedText,
} from '~/features/dashboard-editor/settings/settings-section'
import { createDisclosureStore } from '~/features/dashboard-editor/settings/settings-stores'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { WIDGET_TYPE } from '~/features/dashboard-editor/settings/widget-types'
import { useLocalStore, useStore } from '~/lib/effect-store'
import type { DashboardDef, DashboardFilter, DatePreset, FilterOperator, WidgetDef } from '~/lib/engine'

const FILTER_TYPE_LABEL: Record<DashboardFilter['type'], string> = {
  date_range: 'Period',
  grain: 'Time grain',
  select: 'Pick from a list',
  text: 'Text',
  number: 'Number',
}

interface FilterSettingsProps {
  editor: DashboardEditor
  definition: DashboardDef
  filter: DashboardFilter
}

export function FilterSettings({ editor, definition, filter }: FilterSettingsProps) {
  const filters = definition.filters ?? []
  const index = filters.findIndex((f) => f.id === filter.id)
  const readers = filterReaders(definition, editor.widgets, filter.id)
  const set = (patch: Partial<DashboardFilter>, merge?: string) =>
    editor.updateFilter(filter.id, patch, { merge: merge && `filter.${filter.id}.${merge}` })

  return (
    <div className="flex min-h-full flex-col">
      <SettingsSections className="flex-1">
        <PanelHeader
          eyebrow={
            <>
              <FilterIcon />
              Filter · {FILTER_TYPE_LABEL[filter.type]}
            </>
          }
          onClose={() => editor.select({ kind: 'dashboard' })}
        >
          <HeadingInput
            aria-label="Label"
            placeholder="Untitled filter"
            value={filter.label}
            onChange={(label) => set({ label }, 'label')}
          />
          <code className="text-muted-foreground font-mono text-xs">{`{{${filter.id}}}`}</code>
        </PanelHeader>
        <SettingsSection title="Default" description="What viewers see before they change it.">
          <DefaultControl filter={filter} set={set} />
          {(filter.type === 'text' || filter.type === 'number') && (
            <DefaultOperatorControl filter={filter} set={set} />
          )}
          {filter.type === 'select' && (
            <SettingRow
              label="Pick several"
              description="Viewers can choose more than one value."
              htmlFor="filter-multiple"
            >
              <Switch
                id="filter-multiple"
                checked={filter.multiple === true}
                onCheckedChange={(multiple) => set(multiplePatch(filter, multiple))}
              />
            </SettingRow>
          )}
        </SettingsSection>
        {filter.type === 'select' && (
          <SettingsSection title="Options" description="Listed by a query, which the agent changes.">
            <CodeBlock size="sm">
              <CodeBlockContent wrap>
                {typeof filter.options === 'string' ? filter.options : JSON.stringify(filter.options ?? [])}
              </CodeBlockContent>
            </CodeBlock>
          </SettingsSection>
        )}
        <SettingsSection title="Read by" description={readersLine(readers.length)}>
          {readers.length > 0 && (
            <div className="-mx-3 flex flex-col">
              {readers.map((widget) => {
                const { Icon } = WIDGET_TYPE[widget.type]
                return (
                  <ItemButton
                    key={widget.id}
                    size="list"
                    onClick={() => editor.select({ kind: 'block', id: widget.id })}
                  >
                    <Icon className="text-muted-foreground size-3.5 shrink-0" />
                    <span className="truncate">{widget.title}</span>
                  </ItemButton>
                )
              })}
            </div>
          )}
        </SettingsSection>
      </SettingsSections>
      <FilterFooter
        label={filter.label}
        readers={readers}
        first={index === 0}
        last={index === filters.length - 1}
        onMove={(by) => editor.apply(withFilterMoved(definition, filter.id, by))}
        onRemove={() => {
          editor.apply(withoutFilter(definition, filter.id))
          editor.select({ kind: 'dashboard' })
        }}
      />
    </div>
  )
}

function readersLine(count: number) {
  if (count === 0) return 'No widget reads this filter yet.'
  return count === 1 ? 'One widget narrows with this filter.' : `${count} widgets narrow with this filter.`
}

type SetFilter = (patch: Partial<DashboardFilter>, merge?: string) => void

function DefaultOperatorControl({ filter, set }: { filter: DashboardFilter; set: SetFilter }) {
  const operators = filter.type === 'number' ? NUMBER_OPERATOR_ITEMS : TEXT_OPERATOR_ITEMS
  const items = operators.map((item) => ({ value: item.op, label: item.label }))
  const current = defaultOperatorFor(filter)
  return (
    <SettingRow
      label="Operator"
      description="Initial operator when viewers open the filter."
      htmlFor="filter-default-op"
    >
      <Select
        items={items}
        value={current}
        onValueChange={(value) => {
          if (!value) return
          const op = value as FilterOperator
          const base = filter.type === 'number' ? 'eq' : 'is'
          set({ defaultOperator: op === base ? undefined : op })
        }}
      >
        <SelectTrigger id="filter-default-op" className="w-44">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {operators.map((item) => (
            <SelectItem key={item.op} value={item.op}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  )
}

function DefaultControl({ filter, set }: { filter: DashboardFilter; set: SetFilter }) {
  if (filter.type === 'date_range') return <PeriodDefault filter={filter} set={set} />
  if (filter.type === 'grain') {
    return (
      <ChipGroup
        aria-label="Default grain"
        value={typeof filter.default === 'string' ? filter.default : 'auto'}
        options={GRAIN_CHOICES.map((grain) => ({
          value: grain,
          label: grain === 'auto' ? 'Auto' : GRAIN_LABELS[grain],
        }))}
        onValueChange={(grain) => set({ default: grain })}
      />
    )
  }
  return <TypedDefault filter={filter} set={set} />
}

function PeriodDefault({ filter, set }: { filter: DashboardFilter; set: SetFilter }) {
  const current = typeof filter.default === 'string' && filter.default !== '' ? filter.default : 'all_time'
  const presets = Object.entries(DATE_PRESET_LABELS).map(([value, label]) => ({ value, label }))
  const custom = current in DATE_PRESET_LABELS ? [] : [{ value: current, label: dateLabel(current) }]
  const items = [...custom, ...presets]
  return (
    <SettingRow label="Period" htmlFor="filter-default">
      <Select items={items} value={current} onValueChange={(value) => set({ default: value as DatePreset })}>
        <SelectTrigger id="filter-default" className="w-44">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {items.map((item) => (
            <SelectItem key={item.value} value={item.value}>
              {item.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  )
}

const defaultKey = (value: DashboardFilter['default']) => JSON.stringify(value ?? null)

function PlainTypedDefault({
  filter,
  initialText,
  set,
}: {
  filter: DashboardFilter
  initialText: string
  set: SetFilter
}) {
  const [text, typeText] = useTypedText(defaultKey(filter.default), initialText)
  const several = filter.type === 'select' && filter.multiple === true
  return (
    <SettingRow
      label="Value"
      description={several ? 'Separate values with commas.' : undefined}
      htmlFor="filter-default"
    >
      <Input
        id="filter-default"
        className="w-44"
        inputMode={filter.type === 'number' ? 'decimal' : undefined}
        placeholder={filter.type === 'select' ? 'All' : 'Any'}
        value={text}
        onChange={(event) => {
          const typed = defaultFromText(filter, event.target.value)
          typeText(event.target.value, typed ? defaultKey(typed.value) : undefined)
          if (typed) set({ default: typed.value }, 'default')
        }}
      />
    </SettingRow>
  )
}

function TypedDefault({ filter, set }: { filter: DashboardFilter; set: SetFilter }) {
  const model = defaultEditorModel(filter)
  if (model.kind === 'structured') {
    return (
      <SettingRow label="Value" description="Structured default. Clear to enter a plain value.">
        <div className="flex max-w-44 items-center gap-2">
          <span className="text-ui truncate">{model.summary}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => set({ default: undefined })}>
            Clear
          </Button>
        </div>
      </SettingRow>
    )
  }
  return <PlainTypedDefault filter={filter} initialText={model.text} set={set} />
}

interface FilterFooterProps {
  label: string
  readers: WidgetDef[]
  first: boolean
  last: boolean
  onMove: (by: -1 | 1) => void
  onRemove: () => void
}

export function RemoveFilterConfirmation({
  label,
  readers,
  onCancel,
  onRemove,
}: Pick<FilterFooterProps, 'label' | 'readers' | 'onRemove'> & { onCancel: () => void }) {
  return (
    <ConfirmDeleteDialog
      open
      onOpenChange={(open) => {
        if (!open) onCancel()
      }}
      title={`Remove the ${label} filter?`}
      description={stopsFilteringNote(
        label,
        readers.map((widget) => widget.title),
      )}
      action="Remove filter"
      pending={false}
      onConfirm={onRemove}
    />
  )
}

function FilterFooter({ label, readers, first, last, onMove, onRemove }: FilterFooterProps) {
  const confirmation = useLocalStore(createDisclosureStore)
  const confirming = useStore(confirmation)
  return (
    <div className="border-divider flex items-center gap-2 border-t px-6 py-4">
      <Button
        variant="outline"
        size="icon"
        aria-label="Move left"
        tooltip="Move left"
        disabled={first}
        onClick={() => onMove(-1)}
      >
        <ArrowLeftIcon />
      </Button>
      <Button
        variant="outline"
        size="icon"
        aria-label="Move right"
        tooltip="Move right"
        disabled={last}
        onClick={() => onMove(1)}
      >
        <ArrowRightIcon />
      </Button>
      <Button variant="outline" className="ml-auto" onClick={confirmation.open}>
        Remove filter
      </Button>
      {confirming && (
        <RemoveFilterConfirmation
          label={label}
          readers={readers}
          onCancel={confirmation.close}
          onRemove={onRemove}
        />
      )}
    </div>
  )
}
