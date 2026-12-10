import * as React from 'react'
import * as AutocompletePrimitive from '@ui-sdk/react/autocomplete'
import { FOCUS_RING } from '~/components/ui/focus'
import { MENU_ITEM, MENU_ITEM_CHECKABLE, MENU_ITEM_INDICATOR, MENU_LABEL } from '~/components/ui/menu-item'
import { POPUP_MOTION, POPUP_SURFACE } from '~/components/ui/surface'
import { cn } from '~/lib/cn'
import { CheckIcon, ChevronDownIcon } from 'lucide-react'
import { InputGroup, InputGroupAddon, InputGroupInput } from '~/components/ui/input-group'

function Combobox({
  onOpenChange,
  ...props
}: React.ComponentProps<typeof AutocompletePrimitive.Autocomplete>) {
  // UI SDK: clicking AutocompleteTrigger on an unfocused openOnFocus field focuses the input
  // (opening via trigger-focus) before checking state.open and closing via trigger-press in the same turn.
  const openedByFocus = React.useRef(false)
  return (
    <AutocompletePrimitive.Autocomplete
      onOpenChange={(open, details) => {
        if (open && details.reason === 'trigger-focus') {
          openedByFocus.current = true
          queueMicrotask(() => {
            openedByFocus.current = false
          })
        } else if (!open && details.reason === 'trigger-press' && openedByFocus.current) {
          openedByFocus.current = false
          details.cancel()
          return
        }
        onOpenChange?.(open, details)
      }}
      {...props}
    />
  )
}

function ComboboxInput({
  className,
  ...props
}: Omit<React.ComponentProps<typeof AutocompletePrimitive.AutocompleteInput>, 'className'> & {
  className?: string
}) {
  return (
    <InputGroup data-slot="combobox-input" className={className}>
      <AutocompletePrimitive.AutocompleteInput render={<InputGroupInput />} {...props} />
      <InputGroupAddon align="inline-end" className="py-0 has-[>button]:pr-0.5">
        <AutocompletePrimitive.AutocompleteTrigger
          aria-label="Show suggestions"
          className={cn(
            FOCUS_RING,
            'flex size-6 items-center justify-center rounded-md text-muted-foreground hover:text-foreground focus-visible:text-foreground disabled:pointer-events-none disabled:opacity-50',
          )}
        >
          <ChevronDownIcon className="pointer-events-none size-3.5" />
        </AutocompletePrimitive.AutocompleteTrigger>
      </InputGroupAddon>
    </InputGroup>
  )
}

function ComboboxContent({
  className,
  side = 'bottom',
  sideOffset = 4,
  align = 'start',
  alignOffset = 0,
  ...props
}: React.ComponentProps<typeof AutocompletePrimitive.AutocompleteContent>) {
  return (
    <AutocompletePrimitive.AutocompleteContent
      side={side}
      sideOffset={sideOffset}
      align={align}
      alignOffset={alignOffset}
      className={cn(
        POPUP_SURFACE,
        POPUP_MOTION,
        'relative max-h-(--available-height) w-(--anchor-width) max-w-(--available-width) min-w-32 overflow-x-hidden overflow-y-auto [-webkit-app-region:no-drag]',
        className,
      )}
      {...props}
    />
  )
}

function ComboboxList({
  className,
  ...props
}: React.ComponentProps<typeof AutocompletePrimitive.AutocompleteList>) {
  return (
    <AutocompletePrimitive.AutocompleteList
      className={cn('max-h-72 scroll-py-1 overflow-y-auto overscroll-contain p-1 data-empty:p-0', className)}
      {...props}
    />
  )
}

function ComboboxItem({
  className,
  children,
  checked = false,
  ...props
}: Omit<React.ComponentProps<typeof AutocompletePrimitive.AutocompleteItem>, 'children'> & {
  children?: React.ReactNode
  checked?: boolean
}) {
  return (
    <AutocompletePrimitive.AutocompleteItem
      data-checked={checked || undefined}
      className={cn(MENU_ITEM, MENU_ITEM_CHECKABLE, 'w-full', className)}
      {...props}
    >
      <span className="flex-1 truncate">{children}</span>
      {checked && (
        <span className={MENU_ITEM_INDICATOR}>
          <CheckIcon className="text-foreground" />
        </span>
      )}
    </AutocompletePrimitive.AutocompleteItem>
  )
}

function ComboboxEmpty({
  className,
  ...props
}: React.ComponentProps<typeof AutocompletePrimitive.AutocompleteEmpty>) {
  return (
    <AutocompletePrimitive.AutocompleteEmpty
      className={cn('text-muted-foreground px-3 py-2 text-ui empty:hidden', className)}
      {...props}
    />
  )
}

function ComboboxGroup({
  className,
  ...props
}: React.ComponentProps<typeof AutocompletePrimitive.AutocompleteGroup>) {
  return <AutocompletePrimitive.AutocompleteGroup className={cn(className)} {...props} />
}

function ComboboxLabel({
  className,
  ...props
}: React.ComponentProps<typeof AutocompletePrimitive.AutocompleteGroupLabel>) {
  return <AutocompletePrimitive.AutocompleteGroupLabel className={cn(MENU_LABEL, className)} {...props} />
}

export {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxGroup,
  ComboboxInput,
  ComboboxItem,
  ComboboxLabel,
  ComboboxList,
}
