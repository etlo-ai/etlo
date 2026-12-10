import type { ReactNode } from 'react'
import { StatusDot } from '~/components/status-dot'
import { Badge } from '~/components/ui/badge'
import { FOCUS_RING } from '~/components/ui/focus'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { cn } from '~/lib/cn'

type StatusTone = 'ok' | 'idle' | 'info' | 'warning' | 'error'

interface StatusProps {
  tone: StatusTone
  label: ReactNode
  pending?: boolean
  title?: ReactNode
}

const PILL_VARIANT = { info: 'info', warning: 'warning', error: 'destructive' } as const

export function Status({ tone, label, pending = false, title }: StatusProps) {
  const explained = title !== undefined
  const mark =
    tone === 'ok' || tone === 'idle' ? (
      <span
        data-slot="status"
        data-tone={tone}
        // oxlint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a status explained by a tooltip takes focus, so the keyboard opens the tooltip too
        tabIndex={explained ? 0 : undefined}
        className={cn(
          'text-muted-foreground inline-flex min-w-0 items-center gap-1.5 rounded-sm text-xs whitespace-nowrap',
          FOCUS_RING,
        )}
      >
        {pending ? <Spinner className="size-3 shrink-0" /> : <StatusDot tone={tone} />}
        <span className="truncate">{label}</span>
      </span>
    ) : (
      <Badge
        data-slot="status"
        data-tone={tone}
        variant={PILL_VARIANT[tone]}
        tabIndex={explained ? 0 : undefined}
      >
        {pending && <Spinner data-icon="inline-start" />}
        {label}
      </Badge>
    )
  if (!explained) return mark
  return (
    <Tooltip>
      <TooltipTrigger render={mark} />
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  )
}
