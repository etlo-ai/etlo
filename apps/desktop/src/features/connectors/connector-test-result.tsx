import { ChevronRightIcon } from 'lucide-react'
import type { ReactNode } from 'react'
import { Status } from '~/components/status'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { ItemRow } from '~/components/ui/item'
import { Panel, PanelFooter, PanelHeader } from '~/components/ui/panel'
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '~/components/ui/table'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { cn } from '~/lib/cn'
import type { ConnectorTestResult } from '~/lib/engine'
import { cellText, formatValue, plural, timeAgo } from '~/lib/format'

type StreamResult = ConnectorTestResult['streams'][number]
type TestRequest = ConnectorTestResult['requests'][number]

interface Note {
  label?: string
  text: string
  quiet?: boolean
}

const SHOWN_FIELDS = 6
const NUMBER_COLUMN = 'w-24 shrink-0 text-right tabular-nums'
const DRAWER = 'bg-subtle border-divider divide-divider flex flex-col divide-y border-t text-xs'

function fieldList(fields: readonly string[]) {
  const shown = fields.slice(0, SHOWN_FIELDS).join(', ')
  return fields.length > SHOWN_FIELDS ? `${shown} and ${fields.length - SHOWN_FIELDS} more` : shown
}

function problemsOf(stream: StreamResult): Note[] {
  const failure = stream.error ? [{ text: stream.error }] : []
  return [...failure, ...stream.warnings.map((text) => ({ text }))]
}

function fieldNotes(stream: StreamResult): Note[] {
  const emptyFields = stream.emptyFields ?? []
  const empty =
    emptyFields.length > 0 ? [{ label: 'Sent empty in every record', text: fieldList(emptyFields) }] : []
  const unmapped =
    stream.unmappedFields.length > 0 ? [{ label: 'Not synced', text: fieldList(stream.unmappedFields) }] : []
  return [...empty, ...unmapped]
}

function readNotes(stream: StreamResult): Note[] {
  const partitions = stream.partitions ? [{ text: stream.partitions.note, quiet: true }] : []
  const cutShort =
    stream.records > 0 && !stream.complete
      ? [{ text: `The test stopped after ${plural(stream.pages, 'page')}; the stream has more`, quiet: true }]
      : []
  return [...partitions, ...cutShort]
}

const notesOf = (stream: StreamResult) => [...problemsOf(stream), ...readNotes(stream), ...fieldNotes(stream)]

const noteText = (note: Note) => (note.label ? `${note.label}: ${note.text}` : note.text)

function Disclosure() {
  return (
    <ChevronRightIcon className="text-muted-foreground shrink-0 transition-transform group-has-[button[aria-expanded=true]]/item-row:rotate-90" />
  )
}

function OutcomeMark({ stream }: { stream: StreamResult }) {
  if (stream.error) return <Status tone="error" label="Failed" />
  if (stream.warnings.length > 0) {
    return <Status tone="warning" label={plural(stream.warnings.length, 'warning')} />
  }
  return null
}

function NoteLine({ note }: { note: Note }) {
  if (note.label === undefined) {
    return <li className={cn('break-words', note.quiet && 'text-muted-foreground')}>{note.text}</li>
  }
  return (
    <li className="break-words">
      <span className="text-muted-foreground">{note.label}: </span>
      {note.text}
    </li>
  )
}

function SampleTable({ sample }: { sample: StreamResult['sample'] }) {
  const columns = Object.keys(sample[0] ?? {})
  return (
    <div className="max-h-64 overflow-auto">
      <Table>
        <TableHeader>
          <TableRow>
            {columns.map((column) => (
              <TableHead key={column}>{column}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {sample.map((row, i) => (
            <TableRow key={i}>
              {columns.map((column) => (
                <TableCell key={column} className="max-w-48 truncate">
                  {cellText(row[column], { empty: '—' })}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}

function FoldRow({
  label,
  defaultOpen = false,
  children,
  drawer,
}: {
  label: string
  defaultOpen?: boolean
  children: ReactNode
  drawer: ReactNode
}) {
  return (
    <Collapsible defaultOpen={defaultOpen}>
      <CollapsibleTrigger render={<ItemRow flush aria-label={label} />}>
        <Disclosure />
        {children}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className={DRAWER}>{drawer}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

function StreamRow({ stream }: { stream: StreamResult }) {
  const notes = notesOf(stream)
  const [first] = notes
  return (
    <FoldRow
      label={`Details of ${stream.stream}`}
      defaultOpen={Boolean(stream.error)}
      drawer={
        <>
          {notes.length > 0 && (
            <ul className="flex flex-col gap-1 px-4 py-3">
              {notes.map((note) => (
                <NoteLine key={noteText(note)} note={note} />
              ))}
            </ul>
          )}
          {stream.sample.length > 0 && <SampleTable sample={stream.sample} />}
          {notes.length === 0 && stream.sample.length === 0 && (
            <p className="text-muted-foreground px-4 py-3">Nothing came back to preview.</p>
          )}
        </>
      }
    >
      <span className="flex min-w-0 flex-1 items-center gap-2">
        <span className="shrink-0">{stream.stream}</span>
        <OutcomeMark stream={stream} />
        <span className="text-muted-foreground min-w-0 flex-1 truncate text-xs">
          {first && noteText(first)}
        </span>
      </span>
      <span className={cn(NUMBER_COLUMN, 'text-muted-foreground text-xs')}>
        {formatValue(stream.records)}
      </span>
      <span className={cn(NUMBER_COLUMN, 'text-muted-foreground text-xs')}>
        {formatValue(stream.pages)}
        {stream.records > 0 && !stream.complete && '+'}
      </span>
    </FoldRow>
  )
}

function RequestLine({ request }: { request: TestRequest }) {
  const ok = request.status !== null && request.status !== undefined && request.status < 400
  return (
    <li className="flex h-7 items-center gap-3 px-4">
      <span
        className={cn(
          'w-8 shrink-0 tabular-nums',
          ok ? 'text-success-foreground' : 'text-destructive-foreground',
        )}
      >
        {request.status ?? 'ERR'}
      </span>
      <span className="text-muted-foreground w-14 shrink-0 text-right tabular-nums">{request.ms} ms</span>
      <Tooltip type="label" truncatedOnly>
        <TooltipTrigger render={<span className="min-w-0 flex-1 truncate font-mono" />}>
          {request.url}
        </TooltipTrigger>
        <TooltipContent align="start" className="wrap-anywhere">
          {request.url}
        </TooltipContent>
      </Tooltip>
    </li>
  )
}

export function ConnectorTestResultView({ result }: { result: ConnectorTestResult }) {
  const returned = result.streams.filter((stream) => stream.records > 0).length
  return (
    <Panel>
      <PanelHeader className="text-muted-foreground gap-3 text-xs font-medium">
        <span className="min-w-0 flex-1">Stream</span>
        <span className={NUMBER_COLUMN}>Records</span>
        <span className={NUMBER_COLUMN}>Pages</span>
      </PanelHeader>
      <div className="divide-divider flex flex-col divide-y">
        {result.streams.map((stream) => (
          <StreamRow key={stream.stream} stream={stream} />
        ))}
        {result.requests.length > 0 && (
          <FoldRow
            label="Requests"
            drawer={
              <ul className="flex flex-col py-1">
                {result.requests.map((request, i) => (
                  <RequestLine key={i} request={request} />
                ))}
              </ul>
            }
          >
            <span className="flex min-w-0 flex-1 items-center gap-2">
              <span>Requests</span>
              <span className="text-muted-foreground text-2xs tabular-nums">{result.requests.length}</span>
            </span>
          </FoldRow>
        )}
      </div>
      <PanelFooter className="text-muted-foreground text-xs">
        <span className="min-w-0 flex-1 truncate">
          {returned} of {plural(result.streams.length, 'stream')} returned records
        </span>
        <span className="shrink-0">Tested {timeAgo(result.testedAt, undefined, 'narrow')}</span>
      </PanelFooter>
    </Panel>
  )
}
