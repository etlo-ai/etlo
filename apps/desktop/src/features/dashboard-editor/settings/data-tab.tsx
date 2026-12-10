import { AgentIcon } from '~/components/agent-icon'
import { ChevronRightIcon } from 'lucide-react'
import { Badge } from '~/components/ui/badge'
import { Button } from '~/components/ui/button'
import { CHIP_CLASS } from '~/components/ui/chip-group'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockLine,
} from '~/components/ui/code-block'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { FieldDescription } from '~/components/ui/field'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { asArray, type Result } from '~/features/dashboard/widgets/chart-series'
import { ColumnPicker, KIND_ICON, KIND_LABEL } from '~/features/dashboard-editor/settings/column-picker'
import {
  columnChoices,
  dataRoles,
  drawnWidget,
  rolePatch,
  type DataRole,
} from '~/features/dashboard-editor/settings/data-settings'
import { queryRequests } from '~/features/dashboard-editor/settings/query-settings'
import {
  SettingRow,
  SettingsField,
  SettingsSection,
  SettingsSections,
} from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import type { WidgetDef } from '~/lib/engine'
import { formatWidgetSql } from '~/lib/format-sql'
import { cn } from '~/lib/cn'

interface DataTabProps extends WidgetSectionProps {
  prefillAgent: (text: string) => void
}

export function DataTab({ prefillAgent, ...props }: DataTabProps) {
  return (
    <SettingsSections>
      <ColumnsSection {...props} />
      <QuerySection
        widget={props.widget}
        compiledSql={props.data?.metricInfo?.compiledSql}
        onChangeQuery={() => prefillAgent(queryRequests.query(props.widget))}
      />
    </SettingsSections>
  )
}

function ColumnsSection({ widget, data, set }: WidgetSectionProps) {
  const result = data?.result
  const roles = dataRoles(widget.type)
  if (!result) {
    return (
      <SettingsSection title="Columns">
        <p className="text-muted-foreground text-xs">
          {data?.error
            ? 'The query failed, so there are no columns to pick from. Change it with the agent.'
            : 'The columns show once the query has run.'}
        </p>
      </SettingsSection>
    )
  }
  if (roles.length === 0) {
    const what =
      widget.type === 'kpi'
        ? 'A number shows the column named value; the query decides which columns it returns.'
        : 'What the query returns, each column with its kind.'
    return (
      <SettingsSection title="Columns" description={what}>
        <ResultColumns result={result} />
      </SettingsSection>
    )
  }
  const drawn = drawnWidget(widget, result)
  return (
    <SettingsSection title="Columns" description="Picked from what the query returns.">
      {roles.map((role) =>
        role.multiple ? (
          <ValueChips key={role.role} role={role} widget={drawn} result={result} set={set} />
        ) : (
          <SettingRow key={role.role} label={role.label}>
            <ColumnPicker
              aria-label={role.label}
              value={role.role === 'y' ? asArray(drawn.y)[0] : drawn[role.role]}
              choices={columnChoices(
                role.role === 'x' ? { ...widget, x: drawn.x } : drawn,
                result,
                role.role,
              )}
              none={role.optional ? 'None' : undefined}
              onValueChange={(column) => set(rolePatch(widget, role.role, column))}
            />
          </SettingRow>
        ),
      )}
    </SettingsSection>
  )
}

function ResultColumns({ result }: { result: Result }) {
  return (
    <ul className="flex flex-col gap-3">
      {result.columns.map((column) => {
        const Icon = KIND_ICON[column.kind]
        return (
          <li key={column.name} className="flex items-center gap-2 text-xs">
            <Icon aria-hidden className="text-muted-foreground size-3.5" />
            <span className="font-mono">{column.name}</span>
            <span className="text-muted-foreground text-2xs">{KIND_LABEL[column.kind]}</span>
          </li>
        )
      })}
    </ul>
  )
}

function ValueChips({
  role,
  widget,
  result,
  set,
}: {
  role: DataRole
  widget: WidgetDef
  result: Result
  set: WidgetSectionProps['set']
}) {
  const ys = asArray(widget.y)
  const choices = columnChoices(widget, result, 'y').filter(
    (choice) => choice.kind === 'number' || ys.includes(choice.name),
  )
  const pick = (next: readonly string[]) => {
    const ordered = result.columns.map((column) => column.name).filter((name) => next.includes(name))
    if (ordered.length > 0) set(rolePatch(widget, 'y', ordered.length === 1 ? ordered[0] : ordered))
  }
  const reasons = [
    ...new Set(
      choices.flatMap((choice) => (choice.problem && !ys.includes(choice.name) ? [choice.problem] : [])),
    ),
  ]
  return (
    <SettingsField label={role.label}>
      <ToggleGroup
        multiple
        aria-label={role.label}
        value={ys}
        onValueChange={pick}
        spacing={1.5}
        className="flex-wrap"
      >
        {choices.map((choice) => {
          const on = ys.includes(choice.name)
          return (
            <ToggleGroupItem
              key={choice.name}
              value={choice.name}
              aria-label={`${on ? 'Remove' : 'Add'} ${choice.name}`}
              disabled={!on && choice.problem !== null}
              className={cn(CHIP_CLASS, 'font-mono text-xs font-normal')}
            >
              {choice.name}
            </ToggleGroupItem>
          )
        })}
      </ToggleGroup>
      {reasons.map((reason) => (
        <FieldDescription key={reason}>{reason}</FieldDescription>
      ))}
    </SettingsField>
  )
}

function QuerySql({ written }: { written: string }) {
  const sql = formatWidgetSql(written)
  const lines = useHighlightedCode(sql, 'sql')
  return (
    <CodeBlock size="sm" className="mt-3">
      <CodeBlockActions>
        <CodeBlockCopyButton value={sql} />
      </CodeBlockActions>
      <CodeBlockContent wrap className="max-h-64">
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

function QuerySection({
  widget,
  compiledSql,
  onChangeQuery,
}: {
  widget: WidgetDef
  compiledSql: string | undefined
  onChangeQuery: () => void
}) {
  const metricIds = widget.metric ? [widget.metric] : (widget.metrics ?? [])
  const sql = widget.sql ?? compiledSql ?? ''
  return (
    <SettingsSection
      title={metricIds.length > 0 ? 'Metric' : 'Query'}
      description={
        metricIds.length > 0
          ? 'Backed by governed metric definitions. The agent edits them; you see what runs.'
          : 'Written in SQL. The agent changes it; you see what it runs.'
      }
    >
      {metricIds.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {metricIds.map((id) => (
            <Badge key={id} mono>
              {id}
            </Badge>
          ))}
        </div>
      )}
      {sql && (
        <Collapsible className="flex flex-col items-start text-xs">
          <CollapsibleTrigger render={<Button variant="plain" size="inline" />}>
            <ChevronRightIcon className="transition-transform group-data-open/button:rotate-90" />
            {metricIds.length > 0 ? 'Show compiled SQL' : 'Show SQL'}
          </CollapsibleTrigger>
          <CollapsibleContent className="w-full">
            <QuerySql written={sql} />
          </CollapsibleContent>
        </Collapsible>
      )}
      <Button variant="outline" className="w-full" onClick={onChangeQuery}>
        <AgentIcon data-icon="inline-start" />
        Change the query
      </Button>
    </SettingsSection>
  )
}
