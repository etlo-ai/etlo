import type * as React from 'react'
import { Toggle as TogglePrimitive } from '@ui-sdk/react/toggle'
import { cva, type VariantProps } from 'class-variance-authority'
import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'

const toggleVariants = cva(
  [
    FOCUS_RING,
    "group/toggle inline-flex items-center justify-center gap-1.5 rounded-md text-ui font-medium whitespace-nowrap transition-colors hover:text-foreground focus-visible:border-ring active:bg-muted disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-destructive/20 aria-pressed:bg-muted aria-pressed:text-foreground dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
  ],
  {
    variants: {
      variant: {
        default: 'bg-transparent text-muted-foreground not-aria-pressed:hover:bg-subtle',
        outline:
          'border border-border bg-background not-aria-pressed:hover:bg-subtle dark:bg-input/30 dark:not-aria-pressed:hover:bg-input/50 dark:active:bg-muted dark:aria-pressed:bg-muted',
      },
      size: {
        default: 'h-7.5 min-w-7.5 px-3 has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2',
        sm: 'h-6 min-w-6 rounded-md px-2 text-xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5',
        lg: 'h-8 min-w-8 px-3',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

function Toggle({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<typeof TogglePrimitive> & VariantProps<typeof toggleVariants>) {
  return <TogglePrimitive className={cn(toggleVariants({ variant, size, className }))} {...props} />
}

export { Toggle, toggleVariants }
