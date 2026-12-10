import type { ReactNode } from 'react'
import { CodeIcon } from 'lucide-react'
import { Status } from '~/components/status'
import { ItemRow } from '~/components/ui/item'
import { Panel } from '~/components/ui/panel'
import { QualifiedName, RowMeta, TreeIcon } from '~/features/data/tables/table-row'
import type { SampleModel, SampleSource, SampleTable } from '~/features/specimen/specimen-sample'
import { formatValue, plural } from '~/lib/format'

export function Token({ children }: { children: ReactNode }) {
  return <code className="font-mono">{children}</code>
}

export function RuleText({ text }: { text: string }) {
  return text.split('`').map((part, index) =>
    index % 2 === 1 ? (
      <code key={index} className="text-foreground font-mono text-xs whitespace-nowrap">
        {part}
      </code>
    ) : (
      part
    ),
  )
}

export function sourceDetails(source: SampleSource) {
  const rows = source.tables.reduce((sum, table) => sum + table.rows, 0)
  return `${plural(source.tables.length, 'table')}, ${formatValue(rows, { compact: rows >= 100_000 })} rows`
}

interface TablePanelProps {
  tables: readonly SampleTable[]
  meta?: boolean
}

export function TablePanel({ tables, meta = true }: TablePanelProps) {
  return (
    <Panel>
      <div className="divide-divider flex flex-col divide-y">
        {tables.map((table) => (
          <ItemRow key={table.name} flush aria-label={`Open ${table.name}`}>
            <TreeIcon kind="table" />
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <QualifiedName name={table.name} />
            </span>
            {meta && <RowMeta>{formatValue(table.rows)} rows</RowMeta>}
          </ItemRow>
        ))}
      </div>
    </Panel>
  )
}

interface ModelPanelProps {
  models: readonly SampleModel[]
  meta?: boolean
}

export function ModelPanel({ models, meta = true }: ModelPanelProps) {
  return (
    <Panel>
      <div className="divide-divider flex flex-col divide-y">
        {models.map((model) => (
          <ItemRow key={model.name} flush aria-label={`Open ${model.name}`}>
            <CodeIcon className="text-muted-foreground size-3.5 shrink-0" />
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <QualifiedName name={model.name} />
            </span>
            <Status tone={model.status.tone} label={model.status.label} pending={model.status.pending} />
            {meta && <RowMeta className="w-24">{model.built}</RowMeta>}
          </ItemRow>
        ))}
      </div>
    </Panel>
  )
}
