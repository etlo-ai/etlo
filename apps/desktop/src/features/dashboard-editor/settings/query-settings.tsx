import { AgentIcon } from '~/components/agent-icon'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { ChipGroup } from '~/components/ui/chip-group'
import { Switch } from '~/components/ui/switch'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import {
  SettingRow,
  SettingsField,
  SettingsSection,
} from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import type { WidgetDef } from '~/lib/engine'

type Comparison = 'none' | 'previous' | 'year_ago'

const COMPARISONS = [
  { value: 'none', label: 'Nothing' },
  { value: 'previous', label: 'Previous period' },
  { value: 'year_ago', label: 'Last year' },
] as const

interface QuerySettingsProps extends Pick<WidgetSectionProps, 'widget' | 'data'> {
  askAgent: (text: string) => void
  prefillAgent: (text: string) => void
}

export const queryRequests = {
  sparkline: (widget: WidgetDef, on: boolean) =>
    on
      ? `Give "${widget.title}" a sparkline: one row per day over the period, the last one the value.`
      : `Remove the sparkline from "${widget.title}", so it returns one row.`,
  comparison: (widget: WidgetDef, kind: Comparison) =>
    kind === 'none'
      ? `Stop comparing "${widget.title}" with an earlier period.`
      : `Compare "${widget.title}" with ${kind === 'previous' ? 'the previous period' : 'the same period last year'}.`,
  stack: (widget: WidgetDef) => `Stack "${widget.title}" by `,
  query: (widget: WidgetDef) => `Change the query of "${widget.title}" so that `,
}

const SECTION = {
  title: 'From the query',
  description: 'The query decides these, so changing one asks the agent to rewrite it, into your draft.',
}

export function QuerySettings({ widget, data, askAgent, prefillAgent }: QuerySettingsProps) {
  if (widget.type === 'kpi') {
    const rows = data?.result?.rows.length ?? 0
    const comparison: Comparison = data?.comparison?.kind ?? 'none'
    return (
      <SettingsSection {...SECTION}>
        <SettingRow
          label={<ViaAgent>Sparkline</ViaAgent>}
          description="The trend over the period, under the number."
        >
          <Switch
            aria-label="Sparkline"
            checked={rows > 1}
            onCheckedChange={(on) => askAgent(queryRequests.sparkline(widget, on))}
          />
        </SettingRow>
        <SettingsField label={<ViaAgent>Compare with</ViaAgent>}>
          <ChipGroup
            fill
            aria-label="Compare with"
            value={comparison}
            options={COMPARISONS}
            onValueChange={(kind) => kind !== comparison && askAgent(queryRequests.comparison(widget, kind))}
          />
        </SettingsField>
      </SettingsSection>
    )
  }
  const single = !widget.series && (typeof widget.y === 'string' || widget.y?.length === 1)
  if ((widget.type === 'bar' || widget.type === 'area') && single) {
    return (
      <SettingsSection {...SECTION}>
        <SettingRow
          label={<ViaAgent>Stack by</ViaAgent>}
          description="Split each bar into parts, such as by owner."
        >
          <Button variant="outline" onClick={() => prefillAgent(queryRequests.stack(widget))}>
            Choose…
          </Button>
        </SettingRow>
      </SettingsSection>
    )
  }
  return null
}

function ViaAgent({ children }: { children: string }) {
  return (
    <span className="flex items-center gap-1.5">
      {children}
      <Tooltip>
        <TooltipTrigger
          render={
            <Badge variant="info">
              <AgentIcon data-icon="inline-start" />
              agent
            </Badge>
          }
        />
        <TooltipContent className="max-w-60">
          The query decides this one, so changing it asks the agent to rewrite the widget’s SQL. The change
          lands in your draft to keep or undo.
        </TooltipContent>
      </Tooltip>
    </span>
  )
}
