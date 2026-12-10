import * as React from 'react'
import { Toggle as TogglePrimitive, ToggleGroup as ToggleGroupPrimitive } from '@ui-sdk/react/toggle'
import { type VariantProps } from 'class-variance-authority'
import { cn } from '~/lib/cn'

import { toggleVariants } from '~/components/ui/toggle'

type ToggleGroupSpacing = 0 | 0.5 | 1 | 1.5 | 2 | 3

const SPACING_CLASS: Record<ToggleGroupSpacing, string> = {
  0: 'gap-0',
  0.5: 'gap-0.5',
  1: 'gap-1',
  1.5: 'gap-1.5',
  2: 'gap-2',
  3: 'gap-3',
}

const ToggleGroupContext = React.createContext<
  VariantProps<typeof toggleVariants> & {
    spacing?: ToggleGroupSpacing
    orientation?: 'horizontal' | 'vertical'
    unstyled?: boolean
  }
>({
  size: 'default',
  variant: 'default',
  spacing: 2,
  orientation: 'horizontal',
  unstyled: false,
})

function ToggleGroup({
  className,
  variant,
  size,
  spacing = 2,
  orientation = 'horizontal',
  unstyled = false,
  children,
  ...props
}: Omit<React.ComponentProps<typeof ToggleGroupPrimitive>, 'children'> & {
  children?: React.ReactNode
} & VariantProps<typeof toggleVariants> & {
    spacing?: ToggleGroupSpacing
    orientation?: 'horizontal' | 'vertical'
    unstyled?: boolean
  }) {
  return (
    <ToggleGroupPrimitive
      data-variant={variant}
      data-size={size}
      data-spacing={spacing}
      orientation={orientation}
      className={cn(
        !unstyled && [
          'group/toggle-group flex w-fit flex-row items-center rounded-md data-[size=sm]:rounded-md data-vertical:flex-col data-vertical:items-stretch',
          SPACING_CLASS[spacing],
        ],
        className,
      )}
      {...props}
    >
      <ToggleGroupContext.Provider value={{ variant, size, spacing, orientation, unstyled }}>
        {children}
      </ToggleGroupContext.Provider>
    </ToggleGroupPrimitive>
  )
}

function ToggleGroupItem({
  className,
  children,
  variant = 'default',
  size = 'default',
  ...props
}: React.ComponentProps<typeof TogglePrimitive> & VariantProps<typeof toggleVariants>) {
  const context = React.useContext(ToggleGroupContext)

  return (
    <TogglePrimitive
      data-variant={context.variant || variant}
      data-size={context.size || size}
      data-spacing={context.spacing}
      className={cn(
        !context.unstyled &&
          'shrink-0 group-data-[spacing=0]/toggle-group:rounded-none group-data-[spacing=0]/toggle-group:px-2 focus:z-10 focus-visible:z-10 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-end]:pr-1.5 group-data-[spacing=0]/toggle-group:has-data-[icon=inline-start]:pl-1.5 group-data-horizontal/toggle-group:data-[spacing=0]:first:rounded-l-md group-data-vertical/toggle-group:data-[spacing=0]:first:rounded-t-md group-data-horizontal/toggle-group:data-[spacing=0]:last:rounded-r-md group-data-vertical/toggle-group:data-[spacing=0]:last:rounded-b-md group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:border-l-0 group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:border-t-0 group-data-horizontal/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-l group-data-vertical/toggle-group:data-[spacing=0]:data-[variant=outline]:first:border-t',
        !context.unstyled &&
          toggleVariants({
            variant: context.variant || variant,
            size: context.size || size,
          }),
        className,
      )}
      {...props}
    >
      {children}
    </TogglePrimitive>
  )
}

export { ToggleGroup, ToggleGroupItem }
