import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '~/lib/cn'

const emptyVariants = cva(
  'group/empty flex w-full min-w-0 flex-1 flex-col items-center justify-center rounded-xl text-center text-balance',
  {
    variants: {
      variant: {
        default: '',
        bordered: 'border border-border bg-background',
        dashed: 'border border-dashed border-border',
      },
      size: {
        default: 'gap-4 px-6 py-12',
        sm: 'gap-3 p-4',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

function Empty({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof emptyVariants>) {
  return (
    <div
      data-slot="empty"
      data-variant={variant}
      data-size={size}
      className={cn(emptyVariants({ variant, size, className }))}
      {...props}
    />
  )
}

function EmptyHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-header"
      className={cn('flex max-w-sm flex-col items-center gap-1', className)}
      {...props}
    />
  )
}

const emptyMediaVariants = cva(
  'mb-2 flex shrink-0 items-center justify-center group-data-[size=sm]/empty:mb-0.5 [&_svg]:pointer-events-none [&_svg]:shrink-0',
  {
    variants: {
      variant: {
        default: 'bg-transparent',
        icon: "flex size-8 shrink-0 items-center justify-center rounded-md bg-muted text-foreground group-data-[size=sm]/empty:size-6 group-data-[size=sm]/empty:rounded-sm [&_svg:not([class*='size-'])]:size-4 group-data-[size=sm]/empty:[&_svg:not([class*='size-'])]:size-3.5",
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function EmptyMedia({
  className,
  variant = 'default',
  ...props
}: React.ComponentProps<'div'> & VariantProps<typeof emptyMediaVariants>) {
  return (
    <div
      data-slot="empty-icon"
      data-variant={variant}
      className={cn(emptyMediaVariants({ variant, className }))}
      {...props}
    />
  )
}

function EmptyTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-title"
      className={cn('font-heading text-sm font-medium group-data-[size=sm]/empty:text-ui', className)}
      {...props}
    />
  )
}

function EmptyDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <div
      data-slot="empty-description"
      className={cn(
        'text-ui/relaxed text-muted-foreground text-pretty group-data-[size=sm]/empty:text-xs/relaxed [&>a]:underline [&>a]:underline-offset-4 [&>a:hover]:text-link',
        className,
      )}
      {...props}
    />
  )
}

function EmptyContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="empty-content"
      className={cn(
        'flex w-full max-w-sm min-w-0 flex-col items-center gap-2 text-ui/relaxed text-balance group-data-[size=sm]/empty:text-xs/relaxed',
        className,
      )}
      {...props}
    />
  )
}

export { Empty, EmptyHeader, EmptyTitle, EmptyDescription, EmptyContent, EmptyMedia }
