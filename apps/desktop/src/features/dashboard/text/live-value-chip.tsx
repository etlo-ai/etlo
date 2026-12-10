import type { MouseEvent as ReactMouseEvent } from 'react'
import { readLiveValue } from '@etlo/live-value'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { ChangeBadge } from '~/features/dashboard/widgets/change-badge'
import {
  liveValueClick,
  liveValueDims,
  liveValueTarget,
  showLiveValue,
  type LiveValueLook,
} from '~/features/dashboard/text/live-value'
import { useLiveValueDashboard } from '~/features/dashboard/text/live-value-context'
import { goToLiveValueSource } from '~/features/dashboard/text/live-value-go-to'
import { useNow } from '~/hooks/use-now'
import { cn } from '~/lib/cn'

const LOOK: Record<LiveValueLook, string> = {
  value:
    'text-foreground tabular-nums decoration-faint-foreground decoration-dotted decoration-1 underline-offset-[0.25em] not-in-[.ProseMirror-focused]:underline',
  change: '',
  'no-value': 'text-muted-foreground',
  broken: 'text-destructive-foreground underline decoration-destructive decoration-wavy underline-offset-2',
}

const WRAPPER = 'transition-[opacity,background-color] in-[.ProseMirror-focused]:cursor-default'
const CHIP = '-mx-[0.15em] rounded-[0.3em] px-[0.15em] in-[.ProseMirror-focused]:bg-muted'
const CHIP_HOVER = 'hover:not-in-[.ProseMirror-focused]:bg-subtle'

export function useLiveValueChip(source: string, editing: boolean) {
  const dashboard = useLiveValueDashboard()
  const nowMs = useNow()
  const shown = showLiveValue(source, dashboard, nowMs)
  const target = liveValueTarget(readLiveValue(source), dashboard)
  const badgeIsTheChip = shown.look === 'change'
  const leadsSomewhere = target.kind !== 'none'
  const className = cn(
    WRAPPER,
    !badgeIsTheChip && CHIP,
    LOOK[shown.look],
    leadsSomewhere && 'cursor-pointer',
    leadsSomewhere && !badgeIsTheChip && CHIP_HOVER,
    liveValueDims(target, dashboard) && 'opacity-50',
  )
  const handleMouseDown = (event: ReactMouseEvent) => {
    const click = liveValueClick(target, { editing })
    if (click.kind === 'to-text') return
    event.preventDefault()
    event.stopPropagation()
    goToLiveValueSource(click.target, document)
  }
  return { shown, className, handleMouseDown }
}

export function LiveValueChipContent({ shown }: { shown: ReturnType<typeof showLiveValue> }) {
  return (
    <>
      <Tooltip>
        <TooltipTrigger render={<span aria-hidden />}>
          {shown.look === 'change' ? <ChangeBadge change={shown.change} size="sentence" /> : shown.text}
        </TooltipTrigger>
        <TooltipContent render={<span />}>{shown.hover}</TooltipContent>
      </Tooltip>
      <span className="sr-only">{shown.spoken}</span>
    </>
  )
}

export function LiveValueChip({ source }: { source: string }) {
  const { shown, className, handleMouseDown } = useLiveValueChip(source, false)
  return (
    <span
      role="presentation"
      data-slot="live-value"
      data-live-value={shown.look}
      className={className}
      onMouseDown={handleMouseDown}
    >
      <LiveValueChipContent shown={shown} />
    </span>
  )
}
