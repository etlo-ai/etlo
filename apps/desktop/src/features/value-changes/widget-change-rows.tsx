import type { ReactNode } from 'react'
import { BarChartIcon, KpiIcon, WarningIcon } from '~/components/icons'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { ChangeBadge } from '~/features/dashboard/widgets/change-badge'
import type { KeptValueChanges } from '~/lib/engine'
import { changeLines, lineText, type ChangeLine } from './value-changes-text'
import { cn } from '~/lib/cn'

type KeptWidgetChange = KeptValueChanges['changed'][number]

function RowsText({ line }: { line: Extract<ChangeLine, { kind: 'rows' | 'note' }> }) {
  if (line.kind === 'note' || line.count === null) return <span>{line.text}</span>
  return (
    <Tooltip>
      <TooltipTrigger render={<span>{line.text}</span>} />
      <TooltipContent>{line.count}</TooltipContent>
    </Tooltip>
  )
}

const INDENTED = 'grid grid-cols-[0.875rem_minmax(0,1fr)] gap-x-2'

function NumberRow({
  icon,
  title,
  muted = false,
  value,
  delta,
  hasDeltaColumn,
}: {
  icon: ReactNode
  title: string
  muted?: boolean
  value?: ReactNode
  delta?: ReactNode
  hasDeltaColumn: boolean
}) {
  return (
    <li
      className={cn(
        'grid min-h-7 items-center gap-x-2',
        hasDeltaColumn
          ? 'grid-cols-[0.875rem_minmax(0,1fr)_auto_5rem]'
          : 'grid-cols-[0.875rem_minmax(0,1fr)_auto]',
      )}
    >
      <span className="text-muted-foreground flex">{icon}</span>
      <span className={cn('truncate text-ui', muted ? 'text-muted-foreground' : 'text-foreground')}>
        {title}
      </span>
      <span className="text-end tabular-nums">{value}</span>
      {hasDeltaColumn && (
        <span className="text-muted-foreground flex justify-end text-2xs tabular-nums">{delta}</span>
      )}
    </li>
  )
}

const numberIcon = <KpiIcon className="size-3.5" />
const chartIcon = <BarChartIcon className="size-3.5" />

export function FailureRow({ title, aside, text }: { title: string; aside?: string; text: string }) {
  return (
    <li className={cn(INDENTED, 'py-1')}>
      <span className="flex h-5 items-center">
        <WarningIcon className="text-destructive-foreground size-3.5" />
      </span>
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-foreground truncate text-ui">
          {title}
          {aside !== undefined && <span className="text-muted-foreground"> · {aside}</span>}
        </span>
        <Tooltip>
          <TooltipTrigger render={<span className="text-muted-foreground line-clamp-2 break-words" />}>
            {text}
          </TooltipTrigger>
          <TooltipContent align="start">{text}</TooltipContent>
        </Tooltip>
      </div>
    </li>
  )
}

function NoteRow({ note }: { note: string }) {
  return (
    <li className={cn(INDENTED, 'text-muted-foreground pb-1')}>
      <span className="col-start-2">{note}</span>
    </li>
  )
}

function numberLineRow(key: string, title: string, line: ChangeLine, sub: boolean, hasDeltaColumn: boolean) {
  const icon = sub ? null : line.kind === 'value' ? numberIcon : chartIcon
  switch (line.kind) {
    case 'failure':
      return <FailureRow key={key} title={title} text={line.text} />
    case 'value':
      return (
        <NumberRow
          key={key}
          icon={icon}
          title={title}
          muted={sub}
          hasDeltaColumn={hasDeltaColumn}
          value={
            <span className="text-muted-foreground">
              {line.before} <span className="px-0.5">→</span>{' '}
              <span className="text-foreground font-medium">{line.after}</span>
            </span>
          }
          delta={
            line.delta !== null && (
              <ChangeBadge
                size="kpi"
                change={{
                  text: line.delta,
                  tone: line.tone,
                  direction: Math.sign(line.move ?? 0) as -1 | 0 | 1,
                }}
              />
            )
          }
        />
      )
    case 'rows':
    case 'note':
      return (
        <NumberRow
          key={key}
          icon={icon}
          title={title}
          muted={sub}
          hasDeltaColumn={hasDeltaColumn}
          value={
            <span className="text-muted-foreground">
              <RowsText line={line} />
            </span>
          }
        />
      )
  }
}

function numberWidgetRows(entry: KeptWidgetChange, note: string | null, hasDeltaColumn: boolean) {
  const lines = changeLines(entry)
  const valueLines = lines.filter((line) => line.kind === 'value')
  const named = valueLines.length > 1 && valueLines.every((line) => line.column !== null)
  const title = entry.widget.title
  const rows = named
    ? [
        <NumberRow key="title" icon={numberIcon} title={title} hasDeltaColumn={hasDeltaColumn} />,
        ...lines.map((line) =>
          numberLineRow(
            lineText(line),
            line.kind === 'value' ? (line.column ?? title) : '',
            line,
            true,
            hasDeltaColumn,
          ),
        ),
      ]
    : lines.map((line, index) =>
        numberLineRow(lineText(line), index === 0 ? title : '', line, index > 0, hasDeltaColumn),
      )
  if (note === null) return rows
  return [...rows, <NoteRow key="note" note={note} />]
}

function otherWidgetRows(entry: KeptWidgetChange, note: string | null) {
  const lines = changeLines(entry)
  const failures = lines.filter((line) => line.kind === 'failure')
  const summaries = lines.filter((line) => line.kind !== 'failure')
  const title = entry.widget.title
  const rows: ReactNode[] = []
  if (summaries.length > 0) {
    rows.push(
      <li key="summary" className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-0.5">
        <span className="flex min-w-0 items-center gap-2">
          <span className="text-muted-foreground flex shrink-0">{chartIcon}</span>
          <span className="text-foreground truncate text-ui">{title}</span>
        </span>
        <span className="text-muted-foreground ms-auto flex flex-wrap items-baseline justify-end gap-x-1.5 text-end tabular-nums">
          {summaries.map((line, index) => (
            <span key={lineText(line)} className="inline-flex items-baseline gap-1.5">
              {index > 0 && (
                <span aria-hidden="true" className="text-faint-foreground">
                  ·
                </span>
              )}
              {line.kind === 'rows' || line.kind === 'note' ? (
                <RowsText line={line} />
              ) : (
                <span>{lineText(line)}</span>
              )}
            </span>
          ))}
        </span>
      </li>,
    )
  }
  for (const failure of failures) {
    rows.push(<FailureRow key={failure.text} title={title} text={failure.text} />)
  }
  if (note !== null) rows.push(<NoteRow key="note" note={note} />)
  return rows
}

const hasNumberChange = (entry: KeptWidgetChange) => changeLines(entry).some((line) => line.kind === 'value')

const hasAnyDelta = (entries: readonly KeptWidgetChange[]) =>
  entries.some((entry) => changeLines(entry).some((line) => line.kind === 'value' && line.delta !== null))

export function WidgetChangeRows({
  widgets,
  noteOf,
}: {
  widgets: readonly KeptWidgetChange[]
  noteOf: (entry: KeptWidgetChange) => string | null
}) {
  const numbers = widgets.filter(hasNumberChange)
  const others = widgets.filter((entry) => !hasNumberChange(entry))
  const hasDeltaColumn = hasAnyDelta(numbers)
  return (
    <>
      {numbers.length > 0 && (
        <ul className="flex flex-col">
          {numbers.map((entry) => (
            <li key={entry.widget.id}>
              <ul className="flex flex-col">{numberWidgetRows(entry, noteOf(entry), hasDeltaColumn)}</ul>
            </li>
          ))}
        </ul>
      )}
      {others.length > 0 && (
        <ul className="flex flex-col">
          {others.map((entry) => (
            <li key={entry.widget.id}>
              <ul className="flex flex-col">{otherWidgetRows(entry, noteOf(entry))}</ul>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}
