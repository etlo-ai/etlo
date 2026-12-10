import { SectionTitle } from '~/components/section'
import { ErrorIcon, SuccessIcon, WarningIcon } from '~/components/icons'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Badge } from '~/components/ui/badge'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockLine,
} from '~/components/ui/code-block'
import { Panel } from '~/components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table'
import {
  checkDefinitionSummary,
  checkFinding,
  formatOffendingCount,
  formatSampleCell,
  MAX_DISPLAY_SAMPLE_ROWS,
  sampleRowColumns,
  type CheckOutcomeBucket,
} from '~/features/data/tables/model-checks-model'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import type { ModelCheck, ModelCheckOutcome } from '~/lib/engine'

export function OutcomeIcon({ bucket }: { bucket: CheckOutcomeBucket }) {
  switch (bucket) {
    case 'passed':
      return <SuccessIcon className="text-success-foreground size-3.5 shrink-0" />
    case 'warning':
      return <WarningIcon className="text-warning-foreground size-3.5 shrink-0" />
    case 'failed':
      return <ErrorIcon className="text-destructive-foreground size-3.5 shrink-0" />
  }
}

function SqlRulePreview({ sql }: { sql: string }) {
  const lines = useHighlightedCode(sql, 'sql')
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground text-xs">Check SQL</span>
      <CodeBlock size="sm">
        <CodeBlockActions>
          <CodeBlockCopyButton value={sql} />
        </CodeBlockActions>
        <CodeBlockContent lineNumbers className="max-h-48">
          {lines.map((line, index) => (
            <CodeBlockLine key={index}>{line}</CodeBlockLine>
          ))}
        </CodeBlockContent>
      </CodeBlock>
    </div>
  )
}

function RuleDefinitionBox({ definition }: { definition: ModelCheck | undefined }) {
  if (!definition) return null
  if (definition.kind === 'sql') return <SqlRulePreview sql={definition.sql} />
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-muted-foreground text-xs">Rule definition</span>
      <code className="border-border bg-code text-foreground block rounded-md border px-3 py-2 font-mono text-xs leading-relaxed break-words">
        {checkDefinitionSummary(definition)}
      </code>
    </div>
  )
}

function SampleRowsTable({ rows }: { rows: readonly Record<string, unknown>[] }) {
  const shown = rows.slice(0, MAX_DISPLAY_SAMPLE_ROWS)
  const columns = sampleRowColumns(shown)
  if (shown.length === 0 || columns.length === 0) return null
  return (
    <Panel>
      <Table className="font-mono">
        <TableHeader className="bg-subtle">
          <TableRow className="hover:bg-transparent">
            {columns.map((column) => (
              <TableHead key={column} className="px-3 whitespace-nowrap">
                {column}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {shown.map((row, index) => (
            <TableRow key={index}>
              {columns.map((column) => (
                <TableCell key={column} className="max-w-xs truncate px-3 whitespace-nowrap">
                  {formatSampleCell(row[column])}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Panel>
  )
}

function OutcomeBody({ outcome }: { outcome: ModelCheckOutcome }) {
  switch (outcome.status) {
    case 'passed':
      return (
        <Alert variant="success">
          <SuccessIcon />
          <AlertDescription>0 offending rows on the latest build.</AlertDescription>
        </Alert>
      )
    case 'error':
      return (
        <Alert variant="destructive">
          <AlertDescription className="font-mono">{outcome.error}</AlertDescription>
        </Alert>
      )
    case 'failed':
      return (
        <>
          {outcome.samplesHidden && (
            <p className="text-muted-foreground text-xs">
              Sample rows are hidden because the workspace's secrets couldn't be read to mask them.
            </p>
          )}
          {outcome.sampleRows.length > 0 && (
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium">Offending sample rows</span>
                <span className="text-muted-foreground text-xs tabular-nums">
                  Showing {Math.min(outcome.sampleRows.length, MAX_DISPLAY_SAMPLE_ROWS)} of{' '}
                  {outcome.offendingCount}
                </span>
              </div>
              <SampleRowsTable rows={outcome.sampleRows} />
            </div>
          )}
        </>
      )
  }
}

export function CheckInspector({
  outcome,
  definition,
}: {
  outcome: ModelCheckOutcome
  definition: ModelCheck | undefined
}) {
  return (
    <div className="divide-divider flex flex-col divide-y">
      <div className="flex flex-wrap items-start justify-between gap-3 px-6 py-4">
        <div className="flex min-w-0 flex-col gap-1.5">
          <SectionTitle level={3}>{checkFinding(outcome, definition)}</SectionTitle>
          <div className="text-muted-foreground flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
            <span className="text-foreground font-mono">{outcome.id}</span>
            <span>·</span>
            <span className="font-mono">{outcome.kind}</span>
            <span>·</span>
            <span>{outcome.onFail === 'block' ? 'Blocks publish on fail' : 'Warns on fail'}</span>
            <span>·</span>
            <span className="tabular-nums">Ran in {outcome.durationMs} ms</span>
          </div>
        </div>
        {outcome.status === 'failed' && (
          <Badge variant={outcome.onFail === 'block' ? 'destructive' : 'outline'} className="tabular-nums">
            {formatOffendingCount(outcome.offendingCount)}
          </Badge>
        )}
      </div>

      <div className="flex flex-col gap-6 p-6">
        <RuleDefinitionBox definition={definition} />
        <OutcomeBody outcome={outcome} />
      </div>
    </div>
  )
}
