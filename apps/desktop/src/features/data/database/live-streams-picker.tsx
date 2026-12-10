import type { ReactNode } from 'react'
import { LockIcon, RefreshCwIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import { Empty, EmptyDescription } from '~/components/ui/empty'
import { FieldError } from '~/components/ui/field'
import { Spinner } from '~/components/ui/spinner'
import { ConfirmHosts } from '~/features/connectors/option-picker'
import type { DiscoveredStream } from '~/lib/engine'
import { StreamChecklist } from './stream-checklist'
import type { StreamsLoad } from './stream-selection'

interface LiveStreamsPickerProps {
  load: StreamsLoad
  isOn: (stream: DiscoveredStream) => boolean
  onToggle: (stream: DiscoveredStream, checked: boolean) => void
  onConfirmHosts: (hosts: string[]) => void
  onRetry: () => void
  rowEnd: (stream: DiscoveredStream) => ReactNode
}

export function LiveStreamsPicker({
  load,
  isOn,
  onToggle,
  onConfirmHosts,
  onRetry,
  rowEnd,
}: LiveStreamsPickerProps) {
  if (load.status === 'unconfirmed') {
    return <ConfirmHosts hosts={load.hosts} loads="streams" onConfirm={onConfirmHosts} />
  }
  if (load.status === 'failed' || load.status === 'refused') {
    return (
      <div className="flex flex-col gap-2 rounded-md border p-3">
        <FieldError>{load.message}</FieldError>
        <Button type="button" variant="outline" size="sm" className="w-fit" onClick={onRetry}>
          <RefreshCwIcon data-icon="inline-start" />
          Retry
        </Button>
      </div>
    )
  }
  if (load.status === 'locked' || load.status === 'loading') {
    return (
      <Empty variant="dashed" size="sm" className="h-24 flex-row">
        <EmptyDescription className="flex items-center gap-1.5 text-xs">
          {load.status === 'locked' ? (
            <>
              <LockIcon className="size-3 shrink-0" />
              Fill in the settings above to discover streams.
            </>
          ) : (
            <>
              <Spinner className="size-3 shrink-0" />
              Discovering streams…
            </>
          )}
        </EmptyDescription>
      </Empty>
    )
  }
  if (load.streams.length === 0) {
    return (
      <Empty variant="dashed" size="sm" className="h-24">
        <EmptyDescription className="text-xs">No streams discovered yet.</EmptyDescription>
      </Empty>
    )
  }
  return <StreamChecklist streams={load.streams} isOn={isOn} onToggle={onToggle} rowEnd={rowEnd} />
}
