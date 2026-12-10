import { FOCUS_RING } from '~/components/ui/focus'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { cn } from '~/lib/cn'

export function SwatchStrip({ colors, className }: { colors: readonly string[]; className?: string }) {
  return (
    <span
      data-slot="swatch-strip"
      aria-hidden
      className={cn('flex h-5 gap-0.5 overflow-hidden rounded-md', className)}
    >
      {colors.map((color) => (
        <span key={color} className="flex-1" style={{ background: color }} />
      ))}
    </span>
  )
}

export interface SwatchOption<T extends string> {
  value: T
  color: string
  name: string
}

interface SwatchPickerProps<T extends string> {
  value: T | undefined
  onValueChange: (value: T) => void
  colors: readonly SwatchOption<T>[]
  'aria-label': string
  className?: string
}

export function SwatchPicker<T extends string>({
  value,
  onValueChange,
  colors,
  'aria-label': label,
  className,
}: SwatchPickerProps<T>) {
  return (
    <ToggleGroup
      unstyled
      data-slot="swatch-picker"
      aria-label={label}
      value={value === undefined ? [] : [value]}
      onValueChange={(next) => {
        const [picked] = next
        if (picked !== undefined) onValueChange(picked as T)
      }}
      className={cn('flex items-center gap-2', className)}
    >
      {colors.map((option) => (
        <Tooltip key={option.value}>
          <TooltipTrigger
            render={
              <ToggleGroupItem
                value={option.value}
                aria-label={option.name}
                className={cn(
                  FOCUS_RING,
                  'size-5 shrink-0 rounded-full',
                  'data-pressed:outline-2 data-pressed:outline-offset-2 data-pressed:outline-foreground/70 data-pressed:outline-solid',
                )}
                style={{ background: option.color }}
              />
            }
          />
          <TooltipContent>{option.name}</TooltipContent>
        </Tooltip>
      ))}
    </ToggleGroup>
  )
}
