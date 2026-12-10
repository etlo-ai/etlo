import type { ReactNode } from 'react'
import { AgentIcon } from '~/components/agent-icon'
import { HashIcon, SearchIcon } from 'lucide-react'
import { CalendarIcon, CalendarRangeIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { FilterChip } from '~/components/ui/filter-chip'
import { DaysNote, StepButton, type FilterBarEdit } from '~/features/dashboard/filters/dashboard-filters'
import { filterReading, type ShownFilter } from '~/features/dashboard/filters/filter-reading'
import { stepPeriod } from '~/features/dashboard/filters/period-step'
import { useProjectToday } from '~/features/dashboard/filters/project-today'
import { useProjectWeekStart } from '~/lib/project'
import { ADD_FILTER_REQUEST } from '~/features/dashboard-editor/settings/dashboard-settings'
import type { Selection } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import { useSelector } from '~/lib/effect-store'
import type { DashboardFilter } from '~/lib/engine'
import type { ReadableStore } from '~/lib/store'
import { cn } from '~/lib/cn'

export function editorFilterBar(editor: DashboardEditor): FilterBarEdit {
  const { selectionStore, agentChange } = editor
  return {
    chip: (shown) => (
      <SelectableFilter
        {...shown}
        selectionStore={selectionStore}
        agentChanged={agentChange?.filters.includes(shown.filter.id) ?? false}
        onSelect={() => editor.select({ kind: 'filter', id: shown.filter.id })}
      />
    ),
    end: (
      <Button
        variant="ghost"
        data-editor-filter=""
        onClick={() => {
          editor.select({ kind: 'dashboard' })
          editor.prefillAgent(ADD_FILTER_REQUEST)
        }}
      >
        <AgentIcon data-icon="inline-start" />
        Add filter
      </Button>
    ),
  }
}

const FILTER_ICON: Record<DashboardFilter['type'], ReactNode> = {
  date_range: <CalendarIcon />,
  grain: <CalendarRangeIcon />,
  select: null,
  number: <HashIcon />,
  text: <SearchIcon />,
}

interface SelectableFilterProps extends ShownFilter {
  selectionStore: ReadableStore<Selection>
  agentChanged: boolean
  onSelect: () => void
}

function selectableChipProps(filter: DashboardFilter, reading: ReturnType<typeof filterReading>) {
  const isInput = filter.type === 'number' || filter.type === 'text'
  return {
    value: filter.type === 'select' && !reading.active ? undefined : reading.text,
    trailing: (isInput ? 'none' : 'chevron') as 'none' | 'chevron',
  }
}

function SelectableFilter({ selectionStore, agentChanged, onSelect, ...shown }: SelectableFilterProps) {
  const { filter, value } = shown
  const selected = useSelector(
    selectionStore,
    (selection) => selection.kind === 'filter' && selection.id === filter.id,
  )
  const today = useProjectToday()
  const weekStart = useProjectWeekStart()
  const reading = filterReading(shown)
  const period = typeof value === 'string' ? value : 'all_time'
  const steppable = filter.type === 'date_range' && stepPeriod(period, 'back', today, weekStart) !== null
  const { value: chipValue, trailing } = selectableChipProps(filter, reading)
  return (
    <div
      className="relative inline-flex items-center rounded-lg"
      data-editor-filter={filter.id}
      data-editor-frame={!selected && agentChanged ? 'agent' : undefined}
    >
      {steppable && <StepButton direction="back" onStep={onSelect} inert />}
      <FilterChip
        label={filter.label}
        value={chipValue}
        active={reading.active}
        icon={FILTER_ICON[filter.type]}
        trailing={trailing}
        selected={selected}
        onClick={onSelect}
        className={cn(steppable && 'relative -ml-px rounded-none focus-visible:z-10')}
      >
        {filter.type === 'date_range' && <DaysNote />}
      </FilterChip>
      {steppable && <StepButton direction="forward" onStep={onSelect} inert />}
    </div>
  )
}
