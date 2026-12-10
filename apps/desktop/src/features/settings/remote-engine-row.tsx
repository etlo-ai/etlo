import type { ReactNode } from 'react'
import { LaptopIcon, XIcon } from 'lucide-react'
import { DataIcon } from '~/components/icons'
import { Button } from '~/components/ui/button'
import { StatusBadge } from '~/components/status-dot'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import type { EngineKind, NearbyEntry, RecentEntry } from '~/features/settings/remote-engine-list'
import { timeAgo } from '~/lib/format'

interface EngineRowProps {
  kind: EngineKind
  tone: 'ok' | 'idle' | undefined
  name: string
  address: string
  meta: string | undefined
  children: ReactNode
}

const readableAddress = (address: string) => address.replace(/^http:\/\//, '')

function EngineRow({ kind, tone, name, address, meta, children }: EngineRowProps) {
  const Icon = kind === 'engine' ? DataIcon : LaptopIcon
  const detail = meta ? `${readableAddress(address)} · ${meta}` : readableAddress(address)
  return (
    <div className="flex items-center gap-3 px-6 py-4">
      <span className="bg-muted text-muted-foreground relative flex size-8 shrink-0 items-center justify-center rounded-md">
        <Icon className="size-4" />
        {tone && <StatusBadge tone={tone} ring="ring-card" />}
      </span>
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="truncate text-ui font-medium">{name}</div>
        <Tooltip>
          <TooltipTrigger render={<p className="text-muted-foreground truncate text-xs" />}>
            {detail}
          </TooltipTrigger>
          <TooltipContent>{address}</TooltipContent>
        </Tooltip>
      </div>
      <div className="flex shrink-0 items-center gap-2">{children}</div>
    </div>
  )
}

interface RecentRowProps {
  entry: RecentEntry
  busy: boolean
  forgetting: boolean
  onConnect: () => void
  onForget: () => void
}

export function RecentRow({ entry, busy, forgetting, onConnect, onForget }: RecentRowProps) {
  const { connection, tone, version } = entry
  const opened = `opened ${timeAgo(connection.lastUsed, undefined, 'narrow')}`
  return (
    <EngineRow
      kind="engine"
      tone={tone}
      name={connection.name}
      address={connection.url}
      meta={version ? `v${version} · ${opened}` : opened}
    >
      <Button variant="outline" disabled={busy} onClick={onConnect}>
        Connect
      </Button>
      <Button
        variant="ghost"
        size="icon"
        aria-label={`Forget ${connection.name}`}
        tooltip="Forget engine"
        disabled={forgetting}
        onClick={onForget}
      >
        <XIcon />
      </Button>
    </EngineRow>
  )
}

interface NearbyRowProps {
  entry: NearbyEntry
  busy: boolean
  onConnect: () => void
}

export function NearbyRow({ entry, busy, onConnect }: NearbyRowProps) {
  return (
    <EngineRow
      kind={entry.kind}
      tone={entry.tone}
      name={entry.name}
      address={entry.address}
      meta={entry.meta}
    >
      <Button variant="outline" disabled={busy} onClick={onConnect}>
        Connect
      </Button>
    </EngineRow>
  )
}
