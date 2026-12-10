import { cn } from '~/lib/cn'

type Tone = 'ok' | 'warning' | 'failed' | 'syncing' | 'idle'

export function StatusDot({ tone }: { tone: Tone }) {
  return (
    <span
      aria-hidden
      className={cn(
        'size-1.5 shrink-0 rounded-full',
        tone === 'ok' && 'bg-success',
        tone === 'warning' && 'bg-warning',
        tone === 'failed' && 'bg-destructive',
        tone === 'syncing' && 'bg-info animate-pulse',
        tone === 'idle' && 'bg-faint-foreground',
      )}
    />
  )
}

export function StatusBadge({ tone, ring }: { tone: Tone; ring: `ring-${string}` }) {
  return (
    <span className={cn('absolute -right-0.5 -bottom-0.5 flex rounded-full ring-2', ring)}>
      <StatusDot tone={tone} />
    </span>
  )
}
