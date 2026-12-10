import type { ReactNode } from 'react'
import { FOCUS_RING } from '~/components/ui/focus'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { cn } from '~/lib/cn'

export const CHIP_CLASS = cn(
  FOCUS_RING,
  'rounded-md border border-border bg-background text-muted-foreground transition-colors focus-visible:border-ring dark:bg-input/20',
  'not-data-pressed:not-data-active:hover:bg-subtle hover:text-foreground active:bg-muted',
  'data-pressed:border-foreground/20 data-pressed:bg-muted data-pressed:text-foreground',
  'data-active:border-foreground/20 data-active:bg-muted data-active:text-foreground',
)

export interface ChipOption<T extends string> {
  value: T
  label: ReactNode
  tooltip?: string
}

interface ChipGroupProps<T extends string> {
  value: T | undefined
  onValueChange: (value: T) => void
  options: readonly ChipOption<T>[]
  'aria-label': string
  fill?: boolean
  size?: 'default' | 'sm'
  className?: string
}

const SIZE = {
  default: 'h-7.5 min-w-7.5 px-3',
  sm: 'h-6 min-w-6 px-2 text-xs',
}

export function ChipGroup<T extends string>({
  value,
  onValueChange,
  options,
  'aria-label': label,
  fill = false,
  size = 'default',
  className,
}: ChipGroupProps<T>) {
  return (
    <ToggleGroup
      data-slot="chip-group"
      aria-label={label}
      value={value === undefined ? [] : [value]}
      onValueChange={(next) => {
        const [picked] = next
        if (picked !== undefined) onValueChange(picked as T)
      }}
      spacing={1.5}
      className={cn('flex-wrap', fill && 'w-full flex-nowrap', className)}
    >
      {options.map((option) => {
        const chip = (
          <ToggleGroupItem
            key={option.value}
            value={option.value}
            aria-label={option.tooltip}
            className={cn(CHIP_CLASS, SIZE[size], 'font-medium', fill && 'flex-1')}
          >
            {option.label}
          </ToggleGroupItem>
        )
        if (option.tooltip === undefined) return chip
        return (
          <Tooltip key={option.value}>
            <TooltipTrigger render={chip} />
            <TooltipContent>{option.tooltip}</TooltipContent>
          </Tooltip>
        )
      })}
    </ToggleGroup>
  )
}
