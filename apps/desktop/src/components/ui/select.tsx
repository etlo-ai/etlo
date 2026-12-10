import type * as React from 'react'
import * as SelectPrimitive from '@ui-sdk/react/select'
import {
  MENU_ITEM,
  MENU_ITEM_CHECKABLE,
  MENU_ITEM_INDICATOR,
  MENU_LABEL,
  MENU_SEPARATOR,
} from '~/components/ui/menu-item'
import { POPUP_MOTION, POPUP_SURFACE } from '~/components/ui/surface'
import { cn } from '~/lib/cn'
import { ChevronDownIcon, CheckIcon } from 'lucide-react'

const Select = SelectPrimitive.Select

function SelectGroup({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.SelectGroup>) {
  return <SelectPrimitive.SelectGroup className={cn('scroll-my-1', className)} {...props} />
}

function SelectValue({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.SelectValue>) {
  return <SelectPrimitive.SelectValue className={cn('flex flex-1 text-left', className)} {...props} />
}

function SelectTrigger({
  className,
  size = 'default',
  children,
  ...props
}: Omit<React.ComponentProps<typeof SelectPrimitive.SelectTrigger>, 'children'> & {
  children?: React.ReactNode
  size?: 'sm' | 'default'
}) {
  return (
    <SelectPrimitive.SelectTrigger
      data-size={size}
      className={cn(
        "flex w-fit items-center justify-between gap-1.5 rounded-md border border-input bg-input/20 px-3 py-1.5 text-ui whitespace-nowrap transition-colors outline-none hover:not-focus-visible:not-disabled:not-aria-invalid:border-input-hover focus-visible:not-aria-invalid:border-input-focus disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-destructive/60 focus-visible:aria-invalid:border-destructive data-placeholder:text-faint-foreground data-[size=default]:h-7.5 data-[size=sm]:h-6 data-[size=sm]:px-2 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-1.5 dark:bg-input/30 dark:hover:bg-input/50 dark:aria-invalid:border-destructive/50 dark:focus-visible:aria-invalid:border-destructive [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      {children}
      <ChevronDownIcon className="pointer-events-none size-3.5 text-muted-foreground" />
    </SelectPrimitive.SelectTrigger>
  )
}

function SelectContent({
  className,
  side = 'bottom',
  sideOffset = 4,
  align = 'start',
  alignOffset = 0,
  alignItemWithTrigger = true,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.SelectContent>) {
  return (
    <SelectPrimitive.SelectContent
      side={side}
      sideOffset={sideOffset}
      align={align}
      alignOffset={alignOffset}
      alignItemWithTrigger={alignItemWithTrigger}
      className={cn(
        POPUP_SURFACE,
        POPUP_MOTION,
        'relative max-h-(--available-height) w-(--anchor-width) min-w-32 overflow-x-hidden overflow-y-auto p-1 font-sans font-normal tracking-normal [-webkit-app-region:no-drag]',
        className,
      )}
      {...props}
    />
  )
}

function SelectLabel({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.SelectGroupLabel>) {
  return <SelectPrimitive.SelectGroupLabel className={cn(MENU_LABEL, className)} {...props} />
}

function SelectItem({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof SelectPrimitive.SelectItem>, 'children'> & {
  children?: React.ReactNode
}) {
  return (
    <SelectPrimitive.SelectItem
      className={cn(
        MENU_ITEM,
        MENU_ITEM_CHECKABLE,
        'w-full *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2',
        className,
      )}
      {...props}
    >
      <SelectPrimitive.SelectItemText className="flex flex-1 shrink-0 gap-2 whitespace-nowrap">
        {children}
      </SelectPrimitive.SelectItemText>
      <SelectPrimitive.SelectItemIndicator className={MENU_ITEM_INDICATOR}>
        <CheckIcon className="text-foreground" />
      </SelectPrimitive.SelectItemIndicator>
    </SelectPrimitive.SelectItem>
  )
}

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.SelectSeparator>) {
  return <SelectPrimitive.SelectSeparator className={cn(MENU_SEPARATOR, className)} {...props} />
}

export {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
}
