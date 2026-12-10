import type { ComponentProps, ReactNode } from 'react'
import { ChevronDownIcon } from 'lucide-react'
import { cn } from '~/lib/cn'
import { Button } from '~/components/ui/button'

export const FILTER_CHIP_SURFACE =
  'h-7.5 rounded-md border-input bg-input/20 transition-colors dark:bg-input/30 dark:hover:bg-input/50'

export const FILTER_CHIP_ACTIVE =
  'border-primary/30 bg-primary/5 hover:bg-primary/10 aria-expanded:bg-primary/10 dark:bg-primary/10 dark:hover:bg-primary/15 dark:aria-expanded:bg-primary/15'

type FilterChipTrailing = 'chevron' | 'clear-slot' | 'none'

interface FilterChipProps extends Omit<ComponentProps<typeof Button>, 'value'> {
  label: string
  value?: ReactNode
  icon?: ReactNode
  active?: boolean
  selected?: boolean
  trailing?: FilterChipTrailing
}

const FILTER_CHIP_SELECTED =
  'data-selected:border-foreground/30 data-selected:bg-muted dark:data-selected:bg-muted hover:data-selected:bg-muted dark:hover:data-selected:bg-muted'

function TrailingIndicator({ trailing }: { trailing: FilterChipTrailing }) {
  if (trailing === 'chevron') {
    return <ChevronDownIcon className="size-3 shrink-0 text-faint-foreground" aria-hidden />
  }
  if (trailing === 'clear-slot') return <span className="size-3 shrink-0" aria-hidden />
  return null
}

export function FilterChip({
  label,
  value,
  icon,
  active = false,
  selected,
  trailing = 'none',
  className,
  children,
  ...props
}: FilterChipProps) {
  const hasValue = value !== undefined
  const hasIcon = icon !== undefined && icon !== null
  return (
    <Button
      data-slot="filter-chip"
      variant="outline"
      size="default"
      aria-pressed={selected}
      data-selected={selected || undefined}
      className={cn(
        FILTER_CHIP_SURFACE,
        'max-w-72 font-normal',
        trailing !== 'none' && 'pr-2',
        active && FILTER_CHIP_ACTIVE,
        FILTER_CHIP_SELECTED,
        className,
      )}
      {...props}
    >
      {hasIcon && <span className="text-muted-foreground [&_svg]:size-3.5">{icon}</span>}
      <span className={cn(hasValue ? 'text-muted-foreground' : 'text-foreground')}>{label}</span>
      {hasValue && <span className="truncate font-medium">{value}</span>}
      {children}
      <TrailingIndicator trailing={trailing} />
    </Button>
  )
}
