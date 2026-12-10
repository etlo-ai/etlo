import * as React from 'react'
import * as MenuPrimitive from '@ui-sdk/react/menu'
import {
  MENU_ITEM,
  MENU_ITEM_CHECKABLE,
  MENU_ITEM_INDICATOR,
  MENU_LABEL,
  MENU_SEPARATOR,
  MENU_SHORTCUT,
} from '~/components/ui/menu-item'
import { POPUP_MOTION, POPUP_SURFACE } from '~/components/ui/surface'
import { cn } from '~/lib/cn'
import { ChevronRightIcon, CheckIcon } from 'lucide-react'

function ContextMenu({ ...props }: React.ComponentProps<typeof MenuPrimitive.Menu>) {
  return <MenuPrimitive.Menu {...props} />
}

function ContextMenuTrigger({
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuContextTrigger>) {
  return <MenuPrimitive.MenuContextTrigger className={cn('select-none', className)} {...props} />
}

function ContextMenuContent({
  className,
  align = 'start',
  alignOffset = 4,
  side = 'end',
  sideOffset = 0,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuContent>) {
  return (
    <MenuPrimitive.MenuContent
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={cn(
        POPUP_SURFACE,
        POPUP_MOTION,
        'max-h-(--available-height) min-w-32 overflow-x-hidden overflow-y-auto p-1 outline-none [-webkit-app-region:no-drag]',
        className,
      )}
      {...props}
    />
  )
}

function ContextMenuGroup({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuGroup>) {
  return <MenuPrimitive.MenuGroup {...props} />
}

function ContextMenuLabel({
  className,
  inset,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuGroupLabel> & {
  inset?: boolean
}) {
  return <MenuPrimitive.MenuGroupLabel data-inset={inset} className={cn(MENU_LABEL, className)} {...props} />
}

function ContextMenuItem({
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

function ContextMenuSub({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuSub>) {
  return <MenuPrimitive.MenuSub {...props} />
}

function ContextMenuSubTrigger({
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

function ContextMenuSubContent({
  align = 'start',
  alignOffset = -3,
  side = 'end',
  sideOffset = 0,
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuSubContent>) {
  return (
    <MenuPrimitive.MenuSubContent
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={cn(
        POPUP_SURFACE,
        POPUP_MOTION,
        'max-h-(--available-height) min-w-32 overflow-x-hidden overflow-y-auto p-1 outline-none [-webkit-app-region:no-drag]',
        className,
      )}
      {...props}
    />
  )
}

function ContextMenuCheckboxItem({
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
      <span className={MENU_ITEM_INDICATOR}>
        <MenuPrimitive.MenuItemIndicator>
          <CheckIcon className="text-foreground" />
        </MenuPrimitive.MenuItemIndicator>
      </span>
      {children}
    </MenuPrimitive.MenuCheckboxItem>
  )
}

function ContextMenuRadioGroup({ ...props }: React.ComponentProps<typeof MenuPrimitive.MenuRadioGroup>) {
  return <MenuPrimitive.MenuRadioGroup {...props} />
}

function ContextMenuRadioItem({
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
      <span className={MENU_ITEM_INDICATOR}>
        <MenuPrimitive.MenuItemIndicator>
          <CheckIcon className="text-foreground" />
        </MenuPrimitive.MenuItemIndicator>
      </span>
      {children}
    </MenuPrimitive.MenuRadioItem>
  )
}

function ContextMenuSeparator({
  className,
  ...props
}: React.ComponentProps<typeof MenuPrimitive.MenuSeparator>) {
  return <MenuPrimitive.MenuSeparator className={cn(MENU_SEPARATOR, className)} {...props} />
}

function ContextMenuShortcut({ className, ...props }: React.ComponentProps<'span'>) {
  return <span data-slot="context-menu-shortcut" className={cn(MENU_SHORTCUT, className)} {...props} />
}

export {
  ContextMenu,
  ContextMenuTrigger,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuCheckboxItem,
  ContextMenuRadioItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuGroup,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuRadioGroup,
}
