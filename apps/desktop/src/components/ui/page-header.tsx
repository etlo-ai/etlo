import { cva, type VariantProps } from 'class-variance-authority'
import { cn } from '~/lib/cn'

const pageHeaderVariants = cva('border-border flex min-h-12 flex-wrap items-center gap-3 border-b py-2', {
  variants: {
    width: {
      full: 'px-6',
      panel: 'px-4',
      wide: 'px-[max(1.5rem,calc((100%-64rem)/2+1.5rem))]',
      prose: 'px-[max(1.5rem,calc((100%-48rem)/2+1.5rem))]',
    },
  },
  defaultVariants: {
    width: 'full',
  },
})

function PageHeader({
  className,
  width = 'full',
  ...props
}: React.ComponentProps<'header'> & VariantProps<typeof pageHeaderVariants>) {
  return (
    <header
      data-slot="page-header"
      data-width={width}
      className={cn(pageHeaderVariants({ width, className }))}
      {...props}
    />
  )
}

function PageHeaderLeading({
  className,
  hasBack = false,
  ...props
}: React.ComponentProps<'div'> & { hasBack?: boolean }) {
  return (
    <div
      data-slot="page-header-leading"
      className={cn('flex min-w-0 items-center gap-1.5', hasBack && '-ms-2', className)}
      {...props}
    />
  )
}

function PageHeaderTitle({ className, children, ...props }: React.ComponentProps<'h1'>) {
  return (
    <h1
      data-slot="page-header-title"
      className={cn('font-heading truncate text-sm leading-none font-medium', className)}
      {...props}
    >
      {children}
    </h1>
  )
}

function PageHeaderSubtitle({ className, children, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="page-header-subtitle"
      className={cn('text-muted-foreground truncate text-xs', className)}
      {...props}
    >
      <span aria-hidden className="text-faint-foreground me-1.5">
        ·
      </span>
      {children}
    </span>
  )
}

function PageHeaderActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="page-header-actions"
      className={cn('ms-auto flex shrink-0 items-center gap-2', className)}
      {...props}
    />
  )
}

export { PageHeader, PageHeaderActions, PageHeaderLeading, PageHeaderSubtitle, PageHeaderTitle }
