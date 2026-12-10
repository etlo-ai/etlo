import { RadarIcon } from 'lucide-react'
import { Button } from '~/components/ui/button'
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '~/components/ui/empty'
import { StatusDot } from '~/components/status-dot'
import type { TailscaleStatus } from '~/lib/desktop'
import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'

const TAILSCALE_DOWNLOAD = 'https://tailscale.com/download'

interface NoneNearbyProps {
  scanning: boolean
  others: boolean
  tailscale: TailscaleStatus | undefined
  onRescan: () => void
}

function noneNearbyTitle(scanning: boolean, others: boolean) {
  if (scanning) return 'Looking for engines nearby…'
  return others ? 'No other engines nearby' : 'No engines nearby'
}

export function NoneNearby({ scanning, others, tailscale, onRescan }: NoneNearbyProps) {
  return (
    <Empty>
      <EmptyHeader>
        <EmptyMedia variant="icon">
          <RadarIcon className={cn(scanning && 'motion-safe:animate-pulse')} />
        </EmptyMedia>
        <EmptyTitle>{noneNearbyTitle(scanning, others)}</EmptyTitle>
        <EmptyDescription>
          Turn on sharing on another Mac on this network or your tailnet, and it shows up here.
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button variant="outline" size="sm" pending={scanning} onClick={onRescan}>
          Look again
        </Button>
        <TailscaleHint tailscale={tailscale} />
      </EmptyContent>
    </Empty>
  )
}

const hintClass = 'text-muted-foreground flex items-center gap-1.5 text-xs whitespace-nowrap'

function TailscaleHint({ tailscale }: { tailscale: TailscaleStatus | undefined }) {
  if (!tailscale) return null
  if (!tailscale.installed) {
    return (
      <p className={hintClass}>
        <StatusDot tone="idle" />
        On a tailnet?
        <a
          className={cn(FOCUS_RING, 'hover:text-foreground rounded-xs underline underline-offset-4')}
          href={TAILSCALE_DOWNLOAD}
          target="_blank"
          rel="noreferrer"
        >
          Install Tailscale
        </a>
      </p>
    )
  }
  if (!tailscale.self) {
    return (
      <p className={hintClass}>
        <StatusDot tone="idle" />
        Tailscale isn't connected
      </p>
    )
  }
  return null
}
