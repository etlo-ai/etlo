import * as React from 'react'
import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '~/lib/cn'

const alertVariants = cva(
  "group/alert relative grid w-full rounded-lg border px-3 py-2 text-left text-xs has-data-[slot=alert-title]:gap-y-0.5 has-data-[slot=alert-action]:grid-cols-[1fr_auto] has-data-[slot=alert-action]:gap-x-2 has-data-[slot=alert-action]:py-1 has-data-[slot=alert-action]:pr-1 has-data-[slot=alert-action]:not-has-data-[slot=alert-title]:items-center has-data-[slot=alert-action]:not-has-data-[slot=alert-title]:*:[svg]:translate-y-0 has-[>svg]:grid-cols-[auto_1fr] has-[>svg]:gap-x-2 has-[>svg]:has-data-[slot=alert-action]:grid-cols-[auto_1fr_auto] *:[svg]:row-start-1 *:[svg]:shrink-0 *:[svg]:translate-y-px *:[svg:not([class*='size-'])]:size-3.5",
  {
    variants: {
      variant: {
        default: 'bg-card text-card-foreground',
        muted: "border-border bg-subtle text-foreground *:[svg:not([class*='text-'])]:text-muted-foreground",
        destructive:
          'border-destructive/25 bg-destructive/5 text-destructive-foreground *:data-[slot=alert-description]:text-destructive-foreground',
        warning:
          'border-warning/40 bg-warning/10 text-warning-foreground *:data-[slot=alert-description]:text-warning-foreground',
        success:
          'border-success/30 bg-success/5 text-success-foreground *:data-[slot=alert-description]:text-success-foreground',
        info: 'border-info/25 bg-info/5 text-info-foreground *:data-[slot=alert-description]:text-info-foreground',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function Alert({
  className,
  variant,
  role = 'status',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof alertVariants>) {
  return (
    <div
      data-slot="alert"
      data-variant={variant ?? 'default'}
      role={role}
      className={cn(alertVariants({ variant }), className)}
      {...props}
    />
  )
}

function AlertTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-title"
      className={cn(
        'col-start-1 font-medium group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3',
        className,
      )}
      {...props}
    />
  )
}

function AlertDescription({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-description"
      className={cn(
        'text-muted-foreground col-start-1 min-w-0 flex-1 break-words group-has-[>svg]/alert:col-start-2 [&_a]:underline [&_a]:underline-offset-3 [&_p:not(:last-child)]:mb-2',
        className,
      )}
      {...props}
    />
  )
}

function AlertAction({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="alert-action"
      className={cn(
        'text-foreground col-start-2 row-start-1 ml-auto flex shrink-0 items-center gap-1 self-center group-has-data-[slot=alert-title]/alert:row-span-2 group-has-[>svg]/alert:col-start-3',
        className,
      )}
      {...props}
    />
  )
}

export { Alert, AlertTitle, AlertDescription, AlertAction }
