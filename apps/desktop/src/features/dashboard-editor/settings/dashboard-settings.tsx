import { AgentIcon } from '~/components/agent-icon'
import { ChevronRightIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { ItemButton } from '~/components/ui/item'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { Switch } from '~/components/ui/switch'
import { Textarea } from '~/components/ui/textarea'
import {
  HeadingInput,
  PanelHeader,
  SettingRow,
  SettingsSection,
  SettingsSections,
} from '~/features/dashboard-editor/settings/settings-section'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import type { DashboardDef, DashboardFilter } from '~/lib/engine'
import { CURRENCY_OPTIONS, useProjectCurrency } from '~/lib/project'

export const ADD_FILTER_REQUEST = 'Add a filter for '

const DEFAULT_CURRENCY = '__default'

function currencyItems(current: string | undefined, projectCurrency: string) {
  const base = [{ value: DEFAULT_CURRENCY, label: `Default (${projectCurrency})` }, ...CURRENCY_OPTIONS]
  if (!current || base.some((item) => item.value === current)) return base
  return [...base, { value: current, label: current }]
}

function pickedCurrency(choice: string | null): string | undefined {
  return choice === null || choice === DEFAULT_CURRENCY ? undefined : choice
}

const FILTER_KIND: Record<DashboardFilter['type'], string> = {
  date_range: 'Period',
  grain: 'Time grain',
  select: 'List',
  text: 'Text',
  number: 'Number',
}

export function DashboardSettings({
  editor,
  definition,
}: {
  editor: DashboardEditor
  definition: DashboardDef
}) {
  const projectCurrency = useProjectCurrency()
  const items = currencyItems(definition.currency, projectCurrency)
  const filters = definition.filters ?? []
  return (
    <SettingsSections className="min-h-full">
      <PanelHeader eyebrow="Dashboard">
        <HeadingInput
          aria-label="Title"
          placeholder="Untitled dashboard"
          value={definition.title}
          onChange={(title) => editor.updateDashboard({ title }, { merge: 'dashboard.title' })}
        />
      </PanelHeader>
      <SettingsSection
        title="Description"
        description="A sentence or two under the title on what the dashboard is for."
      >
        <Textarea
          aria-label="Description"
          className="min-h-20"
          placeholder="What this dashboard is for, in a line"
          value={definition.description ?? ''}
          onChange={(event) =>
            editor.updateDashboard({ description: event.target.value }, { merge: 'dashboard.description' })
          }
        />
      </SettingsSection>
      <SettingsSection
        title="Format"
        description="Shared currency and series color defaults for widgets on this dashboard."
      >
        <SettingRow label="Currency">
          <Select
            items={items}
            value={definition.currency ?? DEFAULT_CURRENCY}
            onValueChange={(next) => editor.updateDashboard({ currency: pickedCurrency(next) })}
          >
            <SelectTrigger aria-label="Currency" className="w-44">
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
        <SettingRow
          label="Sync series colors"
          description="Keep each series or slice in the same color across charts."
        >
          <Switch
            aria-label="Sync series colors"
            checked={Boolean(definition.syncColors)}
            onCheckedChange={(syncColors) => editor.updateDashboard({ syncColors: syncColors || undefined })}
          />
        </SettingRow>
      </SettingsSection>
      <SettingsSection
        title="Filters"
        description="A new filter changes the queries that read it, so the agent adds it."
      >
        {filters.length > 0 && (
          <div className="-mx-3 flex flex-col">
            {filters.map((filter) => (
              <ItemButton
                key={filter.id}
                size="list"
                onClick={() => editor.select({ kind: 'filter', id: filter.id })}
              >
                <span className="min-w-0 flex-1 truncate">{filter.label}</span>
                <span className="text-muted-foreground text-xs">{FILTER_KIND[filter.type]}</span>
                <ChevronRightIcon className="text-faint-foreground size-3.5 shrink-0" />
              </ItemButton>
            ))}
          </div>
        )}
        <Button variant="outline" className="w-full" onClick={() => editor.prefillAgent(ADD_FILTER_REQUEST)}>
          <AgentIcon data-icon="inline-start" />
          Add filter
        </Button>
      </SettingsSection>
    </SettingsSections>
  )
}
