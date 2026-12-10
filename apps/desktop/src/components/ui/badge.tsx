import type * as React from 'react'
import { mergeProps, renderElement, type RenderProp } from '@ui-sdk/react/primitive'
import { cva, type VariantProps } from 'class-variance-authority'
import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'

const badgeVariants = cva(
  [
    FOCUS_RING,
    'group/badge inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 overflow-hidden rounded-full border border-transparent px-2 py-0.5 text-2xs font-normal whitespace-nowrap [text-box:trim-both_cap_alphabetic] focus-visible:border-ring has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 aria-invalid:border-destructive aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 [a,button]:transition-colors [&>svg]:pointer-events-none [&>svg]:size-3!',
  ],
  {
    variants: {
      variant: {
        secondary:
          'bg-secondary text-secondary-foreground [a]:hover:bg-[color-mix(in_oklab,var(--secondary),var(--foreground)_5%)] [button]:hover:bg-[color-mix(in_oklab,var(--secondary),var(--foreground)_5%)]',
        destructive:
          'border-destructive/25 bg-destructive/10 text-destructive-foreground focus-visible:ring-destructive/20 dark:border-destructive/30 dark:bg-destructive/15 dark:focus-visible:ring-destructive/40 [a]:hover:bg-destructive/20 [button]:hover:bg-destructive/20 dark:[a]:hover:bg-destructive/25 dark:[button]:hover:bg-destructive/25',
        warning:
          'border-warning/30 bg-warning/10 text-warning-foreground dark:border-warning/30 dark:bg-warning/15',
        success:
          'border-success/25 bg-success/10 text-success-foreground dark:border-success/30 dark:bg-success/15',
        info: 'border-info/25 bg-info/10 text-info-foreground dark:border-info/30 dark:bg-info/15',
        outline:
          'border-border bg-input/20 text-foreground dark:bg-input/30 [a]:hover:bg-subtle [button]:hover:bg-subtle',
      },
      mono: {
        true: 'font-mono',
        false: '',
      },
    },
    defaultVariants: {
      variant: 'secondary',
      mono: false,
    },
  },
)

function Badge({
  className,
  variant = 'secondary',
  mono = false,
  render,
  ...props
}: React.ComponentProps<'span'> & { render?: RenderProp } & VariantProps<typeof badgeVariants>) {
  return renderElement(
    'span',
    mergeProps(
      { 'data-slot': 'badge', 'data-variant': variant },
      { className: cn(badgeVariants({ variant, mono }), className) },
      props,
    ),
    render,
  )
}

export { Badge }
