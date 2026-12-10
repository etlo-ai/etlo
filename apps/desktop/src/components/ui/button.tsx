import type * as React from 'react'
import { Button as ButtonPrimitive } from '@ui-sdk/react/button'
import { cva, type VariantProps } from 'class-variance-authority'
import { FOCUS_RING } from '~/components/ui/focus'
import { Spinner } from '~/components/ui/spinner'
import { Tooltip, TooltipContent, TooltipTrigger } from '~/components/ui/tooltip'
import { cn } from '~/lib/cn'

const buttonVariants = cva(
  [
    FOCUS_RING,
    "group/button inline-flex shrink-0 items-center justify-center rounded-md border border-transparent bg-clip-padding text-ui font-medium whitespace-nowrap transition-colors select-none focus-visible:border-ring disabled:pointer-events-none disabled:opacity-50 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5 [&>[data-slot=spinner]+svg:not([data-icon=inline-end])]:hidden",
  ],
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/90 active:bg-primary/80',
        outline:
          'border-border bg-background hover:bg-subtle hover:text-foreground active:bg-muted aria-expanded:bg-muted aria-expanded:text-foreground dark:bg-input/30 dark:hover:bg-input/50 dark:active:bg-input/60',
        secondary:
          'bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklab,var(--secondary),var(--foreground)_5%)] active:bg-[color-mix(in_oklab,var(--secondary),var(--foreground)_9%)] aria-expanded:bg-secondary aria-expanded:text-secondary-foreground',
        ghost:
          'text-muted-foreground hover:bg-subtle hover:text-foreground active:bg-muted aria-expanded:bg-muted aria-expanded:text-foreground',
        destructive:
          'border-destructive/25 bg-destructive/10 text-destructive-foreground hover:bg-destructive/20 active:bg-destructive/25 focus-visible:border-destructive/40 focus-visible:ring-destructive/20 dark:bg-destructive/15 dark:hover:bg-destructive/25 dark:active:bg-destructive/30 dark:focus-visible:ring-destructive/40',
        link: 'text-link underline-offset-4 hover:underline',
        text: 'underline-offset-4 hover:underline',
        plain: 'text-muted-foreground hover:text-foreground active:text-foreground',
      },
      size: {
        default: 'h-7.5 gap-1.5 px-3 text-ui [&_[data-slot=spinner]]:size-3.5',
        xs: "h-5 gap-1 rounded-sm px-2 text-2xs has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_[data-slot=spinner]]:size-3 [&_svg:not([class*='size-'])]:size-3",
        sm: 'h-6 gap-1.5 px-3 text-xs has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_[data-slot=spinner]]:size-3.5',
        lg: 'h-8 gap-1.5 px-4 text-ui has-data-[icon=inline-end]:pr-3 has-data-[icon=inline-start]:pl-3 [&_[data-slot=spinner]]:size-3.5',
        icon: 'size-7.5 [&_[data-slot=spinner]]:size-3.5',
        'icon-xs': "size-5 rounded-sm [&_[data-slot=spinner]]:size-3 [&_svg:not([class*='size-'])]:size-3",
        'icon-sm': 'size-6 [&_[data-slot=spinner]]:size-3.5',
        inline:
          'h-auto gap-1.5 rounded-xs border-0 p-0 text-[length:inherit] leading-[inherit] [&_[data-slot=spinner]]:size-3.5',
      },
      shape: {
        default: '',
        round: 'rounded-full',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
      shape: 'default',
    },
  },
)

type ButtonProps = Omit<React.ComponentProps<typeof ButtonPrimitive>, 'children'> & {
  children?: React.ReactNode
  tooltip?: React.ReactNode
  pending?: boolean
} & VariantProps<typeof buttonVariants>

function Button({
  className,
  variant = 'default',
  size = 'default',
  shape = 'default',
  tooltip,
  pending = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const button = (
    <ButtonPrimitive
      className={cn(buttonVariants({ variant, size, shape, className }))}
      disabled={disabled || pending}
      aria-busy={pending || undefined}
      {...props}
    >
      {pending && <Spinner data-icon="inline-start" />}
      {children}
    </ButtonPrimitive>
  )
  if (tooltip === undefined || tooltip === null || tooltip === false || tooltip === '') return button
  return (
    <Tooltip>
      <TooltipTrigger render={button} />
      <TooltipContent>{tooltip}</TooltipContent>
    </Tooltip>
  )
}

export { Button, buttonVariants }
