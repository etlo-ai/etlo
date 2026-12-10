import * as React from 'react'
import { cn } from '~/lib/cn'

function Kbd({ className, ...props }: React.ComponentProps<'kbd'>) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 items-center justify-center gap-1 rounded-sm bg-muted px-1.5 font-sans text-2xs font-medium text-muted-foreground select-none in-data-[slot=input-group]:rounded-xs in-data-[slot=input-group]:border in-data-[slot=input-group]:border-border in-data-[slot=input-group]:bg-transparent in-data-[slot=tooltip-content]:bg-invert-foreground/15 in-data-[slot=tooltip-content]:text-invert-foreground dark:in-data-[slot=tooltip-content]:bg-muted dark:in-data-[slot=tooltip-content]:text-popover-foreground [&_svg:not([class*='size-'])]:size-3",
        className,
      )}
      {...props}
    />
  )
}

export { Kbd }
