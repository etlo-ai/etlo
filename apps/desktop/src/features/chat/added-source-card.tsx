import { ConnectorLogo } from '~/components/connector-logo'
import { Status } from '~/components/status'
import { Badge } from '~/components/ui/badge'
import { Progress } from '~/components/ui/progress'
import { formatValue, plural } from '~/lib/format'
import { cn } from '~/lib/cn'
import { type AddedSourceOutput, firstSyncView, type FirstSyncTone } from './added-source'
import { BOXED_STEP } from './boxed-step'

const STATUS_TONE: Record<FirstSyncTone, 'ok' | 'idle' | 'info' | 'error'> = {
  running: 'info',
  background: 'idle',
  done: 'ok',
  error: 'error',
}

interface AddedSourceCardProps {
  connector: string
  output: AddedSourceOutput
  streaming: boolean
}

export function AddedSourceCard({ connector, output, streaming }: AddedSourceCardProps) {
  const view = firstSyncView(output, streaming)
  const synced = view.tone === 'done'
  return (
    <div className={cn(BOXED_STEP, 'gap-3')} data-step-card="">
      <div className="flex min-w-0 items-center gap-2">
        <ConnectorLogo id={connector} size={14} />
        <span className="truncate font-medium">{output.name}</span>
        <span className="text-muted-foreground min-w-0 flex-1 truncate tabular-nums">
          {output.streams && plural(output.streams.length, 'stream')}
          {output.streams && view.records !== null && ' · '}
          {view.records !== null && `${formatValue(view.records)} records${synced ? '' : ' so far'}`}
        </span>
        <Status tone={STATUS_TONE[view.tone]} label={view.label} pending={view.tone === 'running'} />
      </div>

      {view.share !== null && (
        <div className="flex items-center gap-2">
          <Progress
            value={Math.round(view.share * 100)}
            aria-label={view.streamsLine ?? 'Sync progress'}
            className="flex-1"
          />
          <span className="text-muted-foreground text-2xs tabular-nums">{view.streamsLine}</span>
        </div>
      )}

      {output.streams && output.streams.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {output.streams.map((stream) => {
            const active = stream === view.reading
            return (
              <Badge key={stream} variant={active ? 'info' : 'outline'} data-step-chip="">
                {stream}
              </Badge>
            )
          })}
        </div>
      )}

      {view.error && <p className="text-destructive-foreground break-words">{view.error}</p>}

      {output.streamsOff.length > 0 && (
        <p className="text-muted-foreground">
          Left off: <span className="font-mono">{output.streamsOff.join(', ')}</span>. Turn them on in the
          source's settings or ask for them.
        </p>
      )}
    </div>
  )
}
