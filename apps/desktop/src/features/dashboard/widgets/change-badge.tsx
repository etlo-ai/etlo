import { TrendingDownIcon, TrendingUpIcon } from 'lucide-react'
import type { KpiChange, KpiTone } from '~/features/dashboard/widgets/kpi'
import { cn } from '~/lib/cn'

type ChangeBadgeSize = 'kpi' | 'sentence'

export const CHANGE_TONE: Record<KpiTone, string> = {
  good: 'bg-success/10 text-success-foreground',
  bad: 'bg-destructive/10 text-destructive-foreground',
  flat: 'bg-muted text-muted-foreground',
}

const SIZE: Record<ChangeBadgeSize, string> = {
  kpi: 'gap-0.5 rounded-md px-1.5 py-1 font-mono text-2xs [&_svg]:size-3',
  sentence:
    'gap-[0.25em] rounded px-[0.4em] py-[0.28em] text-[0.875em] leading-none align-middle [&_svg]:size-[0.9em]',
}

export function ChangeBadge({ change, size }: { change: KpiChange; size: ChangeBadgeSize }) {
  const Icon = change.direction < 0 ? TrendingDownIcon : TrendingUpIcon
  return (
    <span
      data-slot="kpi-change"
      data-tone={change.tone}
      className={cn(
        'inline-flex shrink-0 items-center font-medium whitespace-nowrap tabular-nums [text-box:trim-both_cap_alphabetic]',
        CHANGE_TONE[change.tone],
        SIZE[size],
      )}
    >
      {change.direction !== 0 && <Icon />}
      {change.text}
    </span>
  )
}
