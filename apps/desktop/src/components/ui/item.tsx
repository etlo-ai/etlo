import * as React from 'react'
import { mergeProps, renderElement, type RenderProp } from '@ui-sdk/react/primitive'
import { cva, type VariantProps } from 'class-variance-authority'
import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'

function ItemGroup({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      role="list"
      data-slot="item-group"
      className={cn('group/item-group flex w-full flex-col gap-0.5', className)}
      {...props}
    />
  )
}

const itemVariants = cva(
  [
    FOCUS_RING,
    'group/item flex w-full min-w-0 flex-wrap items-center rounded-md text-left text-ui disabled:pointer-events-none disabled:opacity-50',
  ],
  {
    variants: {
      variant: {
        default:
          'data-selected:bg-muted [a]:not-data-selected:hover:bg-subtle [button]:not-data-selected:hover:bg-subtle [button]:active:bg-muted [label]:not-data-selected:hover:bg-subtle',
        outline:
          'border border-border data-selected:bg-muted [a]:not-data-selected:hover:bg-subtle [button]:not-data-selected:hover:bg-subtle [button]:active:bg-muted [label]:not-data-selected:hover:bg-subtle',
        sidebar:
          'text-muted-foreground not-data-selected:hover:bg-sidebar-hover hover:text-sidebar-accent-foreground focus-visible:ring-sidebar-ring/30 active:bg-sidebar-accent data-selected:bg-sidebar-accent data-selected:text-sidebar-accent-foreground',
        destructive:
          'text-destructive-foreground data-selected:bg-muted [a]:not-data-selected:hover:bg-subtle [button]:not-data-selected:hover:bg-subtle [button]:active:bg-muted [label]:not-data-selected:hover:bg-subtle',
      },
      size: {
        default: 'gap-3 px-3 py-3',
        sm: 'gap-3 px-3 py-2',
        row: 'h-7 flex-nowrap gap-2 rounded-sm px-2 [&_svg.lucide:not([class*=size-])]:size-3.5',
        list: 'min-h-9 flex-nowrap gap-2 px-3 [&_svg.lucide:not([class*=size-])]:size-3.5',
        nav: 'h-7.5 flex-nowrap gap-2 px-2 font-medium [&_svg:not([class*=size-])]:size-3.5',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
)

function Item({
  className,
  variant = 'default',
  size = 'default',
  selected,
  render,
  ...props
}: React.ComponentProps<'div'> & { render?: RenderProp } & VariantProps<typeof itemVariants> & {
    selected?: boolean
  }) {
  return renderElement(
    'div',
    mergeProps(
      {
        'data-slot': 'item',
        'data-variant': variant,
        'data-size': size,
        'data-selected': selected || undefined,
      },
      { className: cn(itemVariants({ variant, size }), className) },
      props,
    ),
    render,
  )
}

type ItemStyleProps = VariantProps<typeof itemVariants> & { selected?: boolean }

type ItemButtonProps = React.ComponentProps<'button'> &
  ItemStyleProps & {
    trailing?: React.ReactNode
  }

function ItemButton({
  className,
  variant = 'default',
  size = 'default',
  selected,
  trailing,
  type = 'button',
  ...props
}: ItemButtonProps) {
  const hasTrailing = trailing !== undefined && trailing !== null && trailing !== false
  const button = (
    <button
      data-slot="item"
      data-selected={selected || undefined}
      type={type}
      className={cn(
        itemVariants({ variant, size }),
        hasTrailing &&
          (variant === 'sidebar'
            ? 'group-hover/item-row:pr-8 group-focus-within/item-row:pr-8 group-has-[[aria-expanded=true]]/item-row:pr-8 group-has-[[aria-busy=true]]/item-row:pr-8 group-hover/item-row:not-data-selected:bg-sidebar-hover'
            : 'group-hover/item-row:pr-8 group-focus-within/item-row:pr-8 group-has-[[aria-expanded=true]]/item-row:pr-8 group-has-[[aria-busy=true]]/item-row:pr-8 group-hover/item-row:not-data-selected:bg-subtle'),
        className,
      )}
      {...props}
    />
  )
  if (!hasTrailing) return button
  return (
    <div data-slot="item-row" className="group/item-row relative flex w-full min-w-0">
      {button}
      <div
        data-slot="item-trailing"
        className="pointer-events-none absolute inset-y-0 right-1 flex items-center opacity-0 group-focus-within/item-row:pointer-events-auto group-focus-within/item-row:opacity-100 group-hover/item-row:pointer-events-auto group-hover/item-row:opacity-100 has-[[aria-busy=true]]:pointer-events-auto has-[[aria-busy=true]]:opacity-100 has-[[aria-expanded=true]]:pointer-events-auto has-[[aria-expanded=true]]:opacity-100"
      >
        {trailing}
      </div>
    </div>
  )
}

const ITEM_ROW_SIZE = {
  row: 'min-h-7 gap-2 py-1',
  list: 'min-h-9 gap-3 py-2',
} as const

function ItemRow({
  size = 'list',
  flush = false,
  className,
  children,
  type = 'button',
  ...props
}: Omit<React.ComponentProps<'button'>, 'className'> & {
  size?: keyof typeof ITEM_ROW_SIZE
  flush?: boolean
  className?: string
}) {
  return (
    <div
      data-slot="item-row"
      data-size={size}
      className={cn(
        'group/item-row relative flex w-full min-w-0 text-ui has-[>button:active]:bg-muted has-[>button:disabled]:opacity-50 not-has-[>button:disabled]:hover:bg-subtle',
        flush ? 'px-4' : 'rounded-md px-3',
        className,
      )}
    >
      <button
        type={type}
        data-slot="item"
        className={cn(
          'absolute inset-0 outline-none focus-visible:ring-2 focus-visible:ring-ring/30 focus-visible:ring-inset',
          !flush && 'rounded-md',
        )}
        {...props}
      />
      <div
        className={cn(
          'pointer-events-none relative flex w-full min-w-0 items-center [&_[data-tooltip-trigger]]:pointer-events-auto [&_a]:pointer-events-auto [&_button]:pointer-events-auto [&_svg.lucide:not([class*=size-])]:size-3.5',
          ITEM_ROW_SIZE[size],
        )}
      >
        {children}
      </div>
    </div>
  )
}

function ItemLabel({
  className,
  variant = 'default',
  size = 'default',
  selected,
  ...props
}: React.ComponentProps<'label'> & ItemStyleProps) {
  return (
    <label
      data-slot="item"
      data-selected={selected || undefined}
      className={cn(itemVariants({ variant, size }), className)}
      {...props}
    />
  )
}

function ItemMedia({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="item-media"
      className={cn(
        "flex shrink-0 items-center justify-center group-has-data-[slot=item-description]/item:self-start [&_svg]:pointer-events-none [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    />
  )
}

function ItemContent({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="item-content"
      className={cn('flex min-w-0 flex-1 flex-col gap-0.5', className)}
      {...props}
    />
  )
}

function ItemTitle({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="item-title"
      className={cn('flex min-w-0 items-center gap-2 text-ui font-medium', className)}
      {...props}
    />
  )
}

function ItemDescription({ className, ...props }: React.ComponentProps<'p'>) {
  return (
    <p
      data-slot="item-description"
      className={cn('text-muted-foreground line-clamp-2 text-xs font-normal', className)}
      {...props}
    />
  )
}

function ItemActions({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="item-actions" className={cn('ml-auto flex items-center gap-2', className)} {...props} />
  )
}

export {
  Item,
  ItemButton,
  ItemRow,
  ItemLabel,
  ItemMedia,
  ItemContent,
  ItemActions,
  ItemGroup,
  ItemTitle,
  ItemDescription,
}
