import type { ReactNode } from 'react'
import { Badge } from '~/components/ui/badge'
import { Checkbox } from '~/components/ui/checkbox'
import { Label } from '~/components/ui/label'
import { plural } from '~/lib/format'

export interface ChecklistStream {
  name: string
  syncMode: 'snapshot' | 'incremental'
  templateId?: string | null
  unavailable?: string | null
}

interface StreamChecklistProps<Stream extends ChecklistStream> {
  streams: Stream[]
  isOn: (stream: Stream) => boolean
  onToggle: (stream: Stream, checked: boolean) => void
  rowEnd: (stream: Stream) => ReactNode
}

export function StreamChecklist<Stream extends ChecklistStream>({
  streams,
  isOn,
  onToggle,
  rowEnd,
}: StreamChecklistProps<Stream>) {
  const on = streams.filter(isOn).length

  return (
    <div className="flex flex-col gap-2">
      <div className="divide-y rounded-md border">
        {streams.map((stream) => {
          const id = `stream-${stream.name}`
          const checked = isOn(stream)
          const locked = checked && on === 1
          return (
            <div key={stream.name} className="flex flex-col">
              <div className="flex items-center">
                <Label htmlFor={id} className="min-w-0 flex-1 gap-3 px-3 py-2 text-xs font-normal">
                  <Checkbox
                    id={id}
                    checked={checked}
                    disabled={locked}
                    onCheckedChange={(value) => onToggle(stream, value === true)}
                  />
                  <span className="min-w-0 flex-1 truncate">{stream.name}</span>
                  {stream.templateId && <Badge>Discovered</Badge>}
                  <Badge variant="outline">
                    {stream.syncMode === 'incremental' ? 'Incremental' : 'Full refresh'}
                  </Badge>
                </Label>
                {rowEnd(stream)}
              </div>
              {stream.unavailable && (
                <p className="text-destructive-foreground flex gap-3 px-3 pb-2 text-xs">
                  <span aria-hidden className="size-4 shrink-0" />
                  {stream.unavailable}
                </p>
              )}
            </div>
          )
        })}
      </div>
      <span className="text-muted-foreground text-xs">
        {on === 0
          ? 'Tick at least one stream to sync.'
          : `${on === streams.length ? `All ${plural(streams.length, 'stream')}` : `${on} of ${streams.length} streams`} sync.`}
      </span>
    </div>
  )
}
