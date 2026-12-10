import type { ReactNode } from 'react'
import { cn } from '~/lib/cn'

type PanelNoticeTone = 'muted' | 'info' | 'warning' | 'error'

interface PanelNoticeProps {
  tone: PanelNoticeTone
  icon?: ReactNode
  children: ReactNode
  action?: ReactNode
}

const TONE_CLASS: Record<PanelNoticeTone, string> = {
  muted: 'bg-subtle text-muted-foreground',
  info: 'bg-info/10 text-info-foreground',
  warning: 'bg-warning/10 text-warning-foreground',
  error: 'bg-destructive/10 text-destructive-foreground',
}

export function PanelNotice({ tone, icon, children, action }: PanelNoticeProps) {
  return (
    <div
      role="status"
      data-slot="panel-notice"
      data-tone={tone}
      className={cn('border-divider flex items-start gap-3 border-b px-4 py-3 text-xs', TONE_CLASS[tone])}
    >
      {icon && <span className="mt-px flex shrink-0 [&_svg:not([class*='size-'])]:size-3.5">{icon}</span>}
      <div className="min-w-0 flex-1 break-words">{children}</div>
      {action && (
        <div className="text-foreground -my-1 ms-auto flex shrink-0 items-center gap-2">{action}</div>
      )}
    </div>
  )
}
