import { SqlIcon, WarningIcon } from '~/components/icons'
import { Alert, AlertDescription } from '~/components/ui/alert'
import { Button } from '~/components/ui/button'
import {
  CodeBlock,
  CodeBlockActions,
  CodeBlockContent,
  CodeBlockCopyButton,
  CodeBlockHeader,
  CodeBlockLine,
  CodeBlockTitle,
} from '~/components/ui/code-block'
import { DialogFooter } from '~/components/ui/dialog'
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from '~/components/ui/empty'
import { Skeleton } from '~/components/ui/skeleton'
import type { DrillTarget } from '~/features/dashboard/drill/drill-actions'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import { formatSql } from '~/lib/format-sql'
import type { ReactNode } from 'react'

function SqlCodeSection({ title, sql, compact }: { title: string; sql: string; compact: boolean }) {
  const lines = useHighlightedCode(sql, 'sql')
  return (
    <CodeBlock size="sm">
      <CodeBlockHeader>
        <CodeBlockTitle>{title}</CodeBlockTitle>
        <CodeBlockActions>
          <CodeBlockCopyButton value={sql} />
        </CodeBlockActions>
      </CodeBlockHeader>
      <CodeBlockContent
        lineNumbers
        className={compact ? 'max-h-[min(32vh,18rem)]' : 'max-h-[min(60vh,36rem)]'}
      >
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

export function SqlFormattedContent({
  sql: raw,
  comparisonSql: rawComparison,
  comparisonLabel,
  pending,
  error,
  onNavigate,
}: {
  sql: string | undefined
  comparisonSql?: string | null
  comparisonLabel?: string
  pending: boolean
  error: string | undefined
  onNavigate: (target: DrillTarget) => void
}) {
  const sql = formatSql(raw?.trim() ?? '')
  const comparisonSql = formatSql(rawComparison?.trim() ?? '')
  let content: ReactNode
  if (pending) {
    content = <Skeleton className="h-40" />
  } else if (error) {
    content = (
      <Alert variant="destructive" role="alert">
        <WarningIcon />
        <AlertDescription>{error}</AlertDescription>
      </Alert>
    )
  } else if (!sql) {
    content = (
      <Empty variant="bordered" size="sm" className="min-h-40">
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <SqlIcon />
          </EmptyMedia>
          <EmptyTitle>This widget has no query</EmptyTitle>
        </EmptyHeader>
      </Empty>
    )
  } else if (!comparisonSql) {
    content = <SqlCodeSection title="SQL" sql={sql} compact={false} />
  } else {
    content = (
      <div className="flex flex-col gap-3">
        <SqlCodeSection title="Primary SQL" sql={sql} compact />
        <SqlCodeSection title={comparisonLabel ?? 'Comparison SQL'} sql={comparisonSql} compact />
      </div>
    )
  }
  return (
    <>
      {content}
      <DialogFooter>
        <Button disabled={!sql} onClick={() => onNavigate({ kind: 'sql', sql })}>
          Open
        </Button>
      </DialogFooter>
    </>
  )
}
