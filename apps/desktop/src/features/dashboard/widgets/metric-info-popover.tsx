import { KeyValueRow } from '~/components/key-value-row'
import { ChevronRightIcon } from 'lucide-react'
import { InfoIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { CodeBlock, CodeBlockContent } from '~/components/ui/code-block'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { ItemButton } from '~/components/ui/item'
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from '~/components/ui/popover'
import { deferredComponent } from '~/lib/deferred-component'
import type { WidgetMetricDetails, WidgetMetricInfo } from '~/lib/engine'
import { cn } from '~/lib/cn'

function CompiledSqlFallback({ sql }: { sql: string }) {
  return (
    <CodeBlock size="sm" className="max-h-64 overflow-auto">
      <CodeBlockContent wrap>{sql}</CodeBlockContent>
    </CodeBlock>
  )
}

const CompiledSqlPreview = deferredComponent(
  () => import('./compiled-sql-preview').then((m) => m.CompiledSqlPreview),
  { fallback: CompiledSqlFallback },
)

interface MetricInfoPopoverProps {
  info: WidgetMetricDetails
  className?: string
}

function MetricEntry({ metric }: { metric: WidgetMetricInfo }) {
  return (
    <div className="divide-divider flex flex-col divide-y">
      <PopoverHeader className="gap-1 p-3">
        <div className="flex items-baseline justify-between gap-3">
          <PopoverTitle className="truncate">{metric.label}</PopoverTitle>
          <code className="text-muted-foreground shrink-0 font-mono text-xs">{metric.id}</code>
        </div>
        {metric.description && (
          <PopoverDescription className="text-xs leading-relaxed text-pretty">
            {metric.description}
          </PopoverDescription>
        )}
      </PopoverHeader>

      <div className="flex flex-col gap-2 p-3 text-xs">
        <div className="flex flex-col">
          <KeyValueRow label={metric.kind === 'derived' ? 'Models' : 'Model'}>
            {metric.models.map((model) => `models.${model}`).join(', ')}
          </KeyValueRow>
          {metric.rows && (
            <KeyValueRow label="Rows">
              <code className="font-mono text-xs">{metric.rows}</code>
            </KeyValueRow>
          )}
          {metric.legs.length > 0 && (
            <KeyValueRow label="Legs">
              {metric.legs.map((leg) => `${leg.alias} = ${leg.metricId}`).join(' · ')}
            </KeyValueRow>
          )}
        </div>

        <div className="flex flex-col gap-1.5">
          <span className="text-muted-foreground">Formula</span>
          <CodeBlock size="sm">
            <CodeBlockContent wrap>{metric.sql}</CodeBlockContent>
          </CodeBlock>
        </div>
      </div>
    </div>
  )
}

function CompiledSqlDisclosure({ sql }: { sql: string }) {
  if (!sql.trim()) return null
  return (
    <Collapsible className="group/sql flex flex-col">
      <div className="p-1">
        <CollapsibleTrigger render={<ItemButton size="row" />}>
          <span className="min-w-0 flex-1 truncate">Compiled SQL</span>
          <ChevronRightIcon className="text-muted-foreground shrink-0 transition-transform group-data-open/sql:rotate-90" />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent className="px-3 pb-3">
        <CompiledSqlPreview sql={sql} />
      </CollapsibleContent>
    </Collapsible>
  )
}

export function MetricInfoPopover({ info, className }: MetricInfoPopoverProps) {
  if (info.metrics.length === 0) return null
  const label =
    info.metrics.length === 1 ? `Metric info for ${info.metrics[0]?.label}` : 'Metric info for this widget'
  return (
    <Popover
      onOpenChange={(open) => {
        if (open && info.compiledSql) void CompiledSqlPreview.preload()
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label={label}
            tooltip="Metric info"
            data-metric-info=""
            className={cn('shrink-0 align-middle', className)}
          />
        }
      >
        <InfoIcon />
      </PopoverTrigger>
      <PopoverContent variant="list" align="start" className="divide-divider w-96 max-w-[90vw] divide-y">
        {info.metrics.map((metric) => (
          <MetricEntry key={metric.id} metric={metric} />
        ))}
        {info.compiledSql && <CompiledSqlDisclosure sql={info.compiledSql} />}
      </PopoverContent>
    </Popover>
  )
}
