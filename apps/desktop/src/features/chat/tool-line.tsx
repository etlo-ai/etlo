import { createContext, type ReactNode } from 'react'
import { CodeBlock, CodeBlockContent, CodeBlockLine } from '~/components/ui/code-block'
import { Spinner } from '~/components/ui/spinner'
import {
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from '~/components/ui/trace'
import { useHighlightedCode } from '~/hooks/use-highlighted-code'
import type { AgentUIMessage } from '~/lib/engine'
import { formatSql } from '~/lib/format-sql'

export type ToolPart = Extract<AgentUIMessage['parts'][number], { type: `tool-${string}` }>

export interface ToolStepFlags {
  done: boolean
  failed: boolean
  running: boolean
  stopped: boolean
}

export const SendContext = createContext<(text: string) => void>(() => {})

export function SqlBlock({ sql, complete }: { sql: string; complete: boolean }) {
  return <HighlightedBlock code={complete ? formatSql(sql) : sql} language="sql" />
}

export function JsonDetail({ value }: { value: unknown }) {
  return <HighlightedBlock code={JSON.stringify(value, null, 2) ?? ''} language="json" />
}

function HighlightedBlock({ code, language }: { code: string; language: string }) {
  const lines = useHighlightedCode(code, language)
  return (
    <CodeBlock size="sm">
      <CodeBlockContent wrap className="max-h-64">
        {lines.map((line, index) => (
          <CodeBlockLine key={index}>{line}</CodeBlockLine>
        ))}
      </CodeBlockContent>
    </CodeBlock>
  )
}

export function ToolLine({
  icon,
  title,
  detail,
  status,
}: {
  icon: ReactNode
  title: string
  detail?: ReactNode
  status?: 'running' | 'error' | 'pending'
}) {
  const hasDetail = Boolean(detail)
  return (
    <TraceCollapsible disabled={!hasDetail}>
      <TraceCollapsibleTrigger>
        <TraceLine status={status}>
          <TraceIcon>{status === 'running' ? <Spinner className="size-3.5" /> : icon}</TraceIcon>
          <TraceTitle>{title}</TraceTitle>
        </TraceLine>
      </TraceCollapsibleTrigger>
      {hasDetail && (
        <TraceCollapsibleContent>
          <TraceDescription className="flex flex-col gap-2">{detail}</TraceDescription>
        </TraceCollapsibleContent>
      )}
    </TraceCollapsible>
  )
}

export function ToolStatusLine({
  icon,
  title,
  detail,
  part,
  flags,
}: {
  icon: ReactNode
  title: string
  detail?: ReactNode
  part: ToolPart
  flags: ToolStepFlags
}) {
  const shownDetail =
    part.state === 'output-error' ? (
      <p className="text-destructive-foreground whitespace-pre-wrap">{part.errorText}</p>
    ) : (
      detail
    )
  if (flags.stopped) {
    return <ToolLine icon={icon} title={`${title} (stopped)`} detail={shownDetail} status="pending" />
  }
  const status = flags.running ? 'running' : flags.failed ? 'error' : undefined
  return <ToolLine icon={icon} title={title} detail={shownDetail} status={status} />
}
