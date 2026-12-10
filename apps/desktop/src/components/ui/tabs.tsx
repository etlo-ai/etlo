import type * as React from 'react'
import * as TabsPrimitive from '@ui-sdk/react/tabs'
import { cva, type VariantProps } from 'class-variance-authority'
import { FOCUS_RING } from '~/components/ui/focus'
import { cn } from '~/lib/cn'

function Tabs({
  className,
  orientation = 'horizontal',
  ...props
}: React.ComponentProps<typeof TabsPrimitive.Tabs>) {
  return (
    <TabsPrimitive.Tabs
      orientation={orientation}
      className={cn('group/tabs flex gap-2 data-[orientation=horizontal]:flex-col', className)}
      {...props}
    />
  )
}

const tabsListVariants = cva('group/tabs-list flex data-[orientation=vertical]:flex-col', {
  variants: {
    variant: {
      default: 'gap-0.5',
      bar: 'w-max items-center gap-1 bg-transparent p-0 data-[size=default]:h-7.5 data-[size=sm]:h-6',
    },
  },
  defaultVariants: {
    variant: 'default',
  },
})

function TabsList({
  className,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<typeof TabsPrimitive.TabsList> &
  VariantProps<typeof tabsListVariants> & {
    size?: 'default' | 'sm'
  }) {
  return (
    <TabsPrimitive.TabsList
      data-variant={variant}
      data-size={size}
      className={cn(tabsListVariants({ variant }), className)}
      {...props}
    />
  )
}

function TabsTrigger({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.TabsTab>) {
  return (
    <TabsPrimitive.TabsTab
      className={cn(
        FOCUS_RING,
        "flex h-7.5 items-center gap-2 rounded-md px-3 text-ui font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground disabled:pointer-events-none disabled:opacity-50 not-data-[selected]:hover:bg-subtle not-data-[selected]:active:bg-muted data-[selected]:bg-muted data-[selected]:text-foreground group-data-[size=sm]/tabs-list:h-6 group-data-[size=sm]/tabs-list:gap-1.5 group-data-[size=sm]/tabs-list:px-2 group-data-[size=sm]/tabs-list:text-xs group-data-[variant=bar]/tabs-list:font-normal group-data-[variant=bar]/tabs-list:select-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    />
  )
}

function TabCount({ className, ...props }: React.ComponentProps<'span'>) {
  return (
    <span
      data-slot="tab-count"
      className={cn('text-2xs font-normal text-muted-foreground tabular-nums', className)}
      {...props}
    />
  )
}

function TabsContent({ className, ...props }: React.ComponentProps<typeof TabsPrimitive.TabsPanel>) {
  return <TabsPrimitive.TabsPanel className={cn(FOCUS_RING, 'rounded-md', className)} {...props} />
}

export { TabCount, Tabs, TabsContent, TabsList, TabsTrigger }
