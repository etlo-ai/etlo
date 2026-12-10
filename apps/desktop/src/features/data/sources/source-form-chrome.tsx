import { ChevronLeftIcon } from 'lucide-react'
import { ConnectorIcon } from '~/components/connector-icon'
import { Button } from '~/components/ui/button'
import { DialogFooter, DialogTitle } from '~/components/ui/dialog'
import { Field, FieldLabel } from '~/components/ui/field'
import { Input } from '~/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import { CATEGORY_LABELS } from '~/lib/connector-display'
import type { FormConnector, SourceReach } from '~/lib/engine'
import { LiveStreamsPicker } from '../database/live-streams-picker'
import { StreamChecklist } from '../database/stream-checklist'
import { isStreamOn, type StreamPicks, type StreamsLoad } from '../database/stream-selection'
import { WebsiteReach } from '../database/website-reach'

const SCHEDULES = [
  { value: '0', label: 'Manual only' },
  { value: '15', label: 'Every 15 minutes' },
  { value: '60', label: 'Every hour' },
  { value: '1440', label: 'Every day' },
]

export function ChosenConnector({ connector, onBack }: { connector: FormConnector; onBack?: () => void }) {
  const category = connector.category && CATEGORY_LABELS[connector.category]
  return (
    <div className="flex items-center gap-3 pr-8">
      {onBack && (
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="-ml-1.5"
          aria-label="Choose another connector"
          tooltip="Choose another connector"
          onClick={onBack}
        >
          <ChevronLeftIcon />
        </Button>
      )}
      <ConnectorIcon connector={connector} />
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <DialogTitle className="truncate">{connector.name}</DialogTitle>
        {category && <span className="text-muted-foreground shrink-0 text-xs">{category}</span>}
      </div>
    </div>
  )
}

export function ConfirmReach({ reach }: { reach: SourceReach }) {
  return (
    <div className="flex flex-col gap-2 rounded-md border px-3 py-2 text-xs">
      <WebsiteReach reach={reach} />
    </div>
  )
}

export function NameAndSchedule({
  connectorName,
  name,
  schedule,
  onNameChange,
  onScheduleChange,
}: {
  connectorName: string
  name: string
  schedule: string
  onNameChange: (name: string) => void
  onScheduleChange: (schedule: string) => void
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field>
        <FieldLabel htmlFor="source-name">Name</FieldLabel>
        <Input
          id="source-name"
          placeholder={connectorName}
          value={name}
          onChange={(event) => onNameChange(event.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel>Refresh</FieldLabel>
        <Select
          items={SCHEDULES}
          value={schedule}
          onValueChange={(value) => onScheduleChange(value as string)}
        >
          <SelectTrigger className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {SCHEDULES.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </div>
  )
}

interface SourceStreamsFieldProps {
  staticStreams: NonNullable<FormConnector['streams']> | null
  liveLoad: StreamsLoad | null
  picks: StreamPicks
  onToggle: (name: string, checked: boolean, defaultSelected: boolean) => void
  onConfirmHosts: (hosts: string[]) => void
  onRetry: () => void
}

export function SourceStreamsField({
  staticStreams,
  liveLoad,
  picks,
  onToggle,
  onConfirmHosts,
  onRetry,
}: SourceStreamsFieldProps) {
  if (!liveLoad && !staticStreams) return null
  return (
    <Field>
      <FieldLabel>Streams</FieldLabel>
      {liveLoad ? (
        <LiveStreamsPicker
          load={liveLoad}
          isOn={(stream) => isStreamOn(stream.name, stream.defaultSelected, picks)}
          onToggle={(stream, checked) => onToggle(stream.name, checked, stream.defaultSelected)}
          onConfirmHosts={onConfirmHosts}
          onRetry={onRetry}
          rowEnd={() => null}
        />
      ) : (
        staticStreams && (
          <StreamChecklist
            streams={staticStreams}
            isOn={(stream) => isStreamOn(stream.name, true, picks)}
            onToggle={(stream, checked) => onToggle(stream.name, checked, true)}
            rowEnd={() => null}
          />
        )
      )}
    </Field>
  )
}

interface SourceFormFooterProps {
  page: number
  last: boolean
  schedule: string
  confirming: boolean
  pending: boolean
  ready: boolean
  onBack: () => void
}

export function SourceFormFooter({
  page,
  last,
  schedule,
  confirming,
  pending,
  ready,
  onBack,
}: SourceFormFooterProps) {
  return (
    <DialogFooter className="-mx-4 border-t px-4 pt-4 sm:items-center">
      {last && schedule !== '0' && (
        <span className="text-muted-foreground">Scheduled syncs run while Etlo is open.</span>
      )}
      <div className="flex gap-2 sm:ml-auto">
        {page > 0 && (
          <Button type="button" variant="outline" onClick={onBack}>
            Back
          </Button>
        )}
        {last ? (
          <Button type="submit" disabled={!ready} pending={pending}>
            {confirming ? 'Confirm and add source' : 'Add source'}
          </Button>
        ) : (
          <Button type="submit" disabled={!ready}>
            Next
          </Button>
        )}
      </div>
    </DialogFooter>
  )
}
