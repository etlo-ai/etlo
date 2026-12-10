import * as React from 'react'
import * as MenuPrimitive from '@ui-sdk/react/menu'
import {
  MENU_ITEM,
  MENU_ITEM_CHECKABLE,
  MENU_ITEM_INDICATOR,
  MENU_LABEL,
  MENU_SEPARATOR,
  MENU_SHORTCUT,
  MENU_SIZE,
  type MenuSize,
} from '~/components/ui/menu-item'
import { POPUP_MOTION, POPUP_SURFACE } from '~/components/ui/surface'
import { cn } from '~/lib/cn'
import { ChevronRightIcon, CheckIcon } from 'lucide-react'

function DropdownMenu({ ...props }: React.ComponentProps<typeof MenuPrimitive.Menu>) {
  return <MenuPrimitive.Menu {...props} />
}

function DropdownMenuTrigger({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuTrigger>) {
  return <MenuPrimitive.MenuTrigger {...props} />
}

function DropdownMenuContent({
  align = 'start',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  size = 'default',
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuContent> & { size?: MenuSize }) {
  return (
    <MenuPrimitive.MenuContent
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      data-size={size}
      className={cn(
        POPUP_SURFACE,
        POPUP_MOTION,
        'group/menu max-h-(--available-height) w-(--anchor-width) min-w-32 overflow-x-hidden overflow-y-auto font-sans font-normal tracking-normal outline-none [-webkit-app-region:no-drag] data-closed:overflow-hidden',
        MENU_SIZE[size],
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuGroup({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuGroup>) {
  return <MenuPrimitive.MenuGroup {...props} />
}

function DropdownMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuGroupLabel> & {
  inset?: boolean
}) {
  return <MenuPrimitive.MenuGroupLabel data-inset={inset} className={cn(MENU_LABEL, className)} {...props} />
}

function DropdownMenuItem({
  className,
  inset,
  variant = 'default',
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuItem> & {
  inset?: boolean
  variant?: 'default' | 'destructive'
}) {
  return (
    <MenuPrimitive.MenuItem
      data-inset={inset}
      data-variant={variant}
      className={cn(MENU_ITEM, className)}
      {...props}
    />
  )
}

function DropdownMenuSub({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuSub>) {
  return <MenuPrimitive.MenuSub {...props} />
}

function DropdownMenuSubTrigger({
  className,
  inset,
  children,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.MenuSubTrigger>, 'children'> & {
  children?: React.ReactNode
  inset?: boolean
}) {
  return (
    <MenuPrimitive.MenuSubTrigger
      data-inset={inset}
      className={cn(MENU_ITEM, 'data-open:bg-accent data-open:text-accent-foreground', className)}
      {...props}
    >
      {children}
      <ChevronRightIcon className="ml-auto" />
    </MenuPrimitive.MenuSubTrigger>
  )
}

const SUB_ALIGN_OFFSET: Record<MenuSize, number> = { default: -3, lg: -6 }

function DropdownMenuSubContent({
  align = 'start',
  alignOffset,
  side = 'end',
  sideOffset = 0,
  size = 'default',
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuSubContent> & { size?: MenuSize }) {
  return (
    <MenuPrimitive.MenuSubContent
      align={align}
      alignOffset={alignOffset ?? SUB_ALIGN_OFFSET[size]}
      side={side}
      sideOffset={sideOffset}
      data-size={size}
      className={cn(
        POPUP_SURFACE,
        POPUP_MOTION,
        'group/menu max-h-(--available-height) w-auto min-w-32 overflow-x-hidden overflow-y-auto outline-none [-webkit-app-region:no-drag] data-closed:overflow-hidden',
        MENU_SIZE[size],
        className,
      )}
      {...props}
    />
  )
}

function DropdownMenuCheckboxItem({
  className,
  children,
  checked,
  inset,
  value,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.MenuCheckboxItem>, 'children' | 'value'> & {
  children?: React.ReactNode
  inset?: boolean
  value?: string
}) {
  const id = React.useId()
  return (
    <MenuPrimitive.MenuCheckboxItem
      value={value ?? id}
      data-inset={inset}
      className={cn(MENU_ITEM, MENU_ITEM_CHECKABLE, className)}
      checked={checked}
      {...props}
    >
      <span className={MENU_ITEM_INDICATOR} data-slot="dropdown-menu-checkbox-item-indicator">
        <MenuPrimitive.MenuItemIndicator>
          <CheckIcon className="text-foreground" />
        </MenuPrimitive.MenuItemIndicator>
      </span>
      {children}
    </MenuPrimitive.MenuCheckboxItem>
  )
}

function DropdownMenuRadioGroup({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuRadioGroup>) {
  return <MenuPrimitive.MenuRadioGroup {...props} />
}

function DropdownMenuRadioItem({
  className,
  children,
  inset,
  ...props
}: Omit<React.ComponentProps<typeof MenuPrimitive.MenuRadioItem>, 'children'> & {
  children?: React.ReactNode
  inset?: boolean
}) {
  return (
    <MenuPrimitive.MenuRadioItem
      data-inset={inset}
      className={cn(MENU_ITEM, MENU_ITEM_CHECKABLE, className)}
      {...props}
    >
      <span className={MENU_ITEM_INDICATOR} data-slot="dropdown-menu-radio-item-indicator">
        <MenuPrimitive.MenuItemIndicator>
          <CheckIcon className="text-foreground" />
        </MenuPrimitive.MenuItemIndicator>
      </span>
      {children}
    </MenuPrimitive.MenuRadioItem>
  )
}

function DropdownMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuSeparator>) {
  return <MenuPrimitive.MenuSeparator className={cn(MENU_SEPARATOR, className)} {...props} />
}

function DropdownMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return <span data-slot="dropdown-menu-shortcut" className={cn(MENU_SHORTCUT, className)} {...props} />
}

export {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuItem,
  DropdownMenuCheckboxItem,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuSub,
  DropdownMenuSubTrigger,
  DropdownMenuSubContent,
}
