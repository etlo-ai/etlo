import type * as React from 'react'
import {
  Popover as PopoverPrimitive,
  PopoverContent as PopoverContentPrimitive,
  PopoverDescription as PopoverDescriptionPrimitive,
  PopoverTitle as PopoverTitlePrimitive,
  PopoverTrigger as PopoverTriggerPrimitive,
} from '@ui-sdk/react/popover'
import { cva, type VariantProps } from 'class-variance-authority'
import { POPUP_MOTION, POPUP_SURFACE } from '~/components/ui/surface'
import { cn } from '~/lib/cn'

function Popover({ ...props }: React.ComponentProps<typeof PopoverPrimitive>) {
  return <PopoverPrimitive {...props} />
}

function PopoverTrigger({ ...props }: React.ComponentProps<typeof PopoverTriggerPrimitive>) {
  return <PopoverTriggerPrimitive {...props} />
}

const popoverContentVariants = cva(
  cn(
    POPUP_SURFACE,
    POPUP_MOTION,
    'flex w-72 flex-col font-sans text-ui font-normal tracking-normal outline-hidden [-webkit-app-region:no-drag]',
  ),
  {
    variants: {
      variant: {
        default: 'gap-3 p-3',
        list: 'gap-0 overflow-hidden p-0',
      },
    },
    defaultVariants: {
      variant: 'default',
    },
  },
)

function PopoverContent({
  className,
  variant = 'default',
  align = 'center',
  alignOffset = 0,
  side = 'bottom',
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof PopoverContentPrimitive> & VariantProps<typeof popoverContentVariants>) {
  return (
    <PopoverContentPrimitive
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={cn(popoverContentVariants({ variant }), className)}
      {...props}
    />
  )
}

function PopoverHeader({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div data-slot="popover-header" className={cn('flex flex-col gap-1 text-ui', className)} {...props} />
  )
}

function PopoverTitle({ className, ...props }: React.ComponentProps<typeof PopoverTitlePrimitive>) {
  return <PopoverTitlePrimitive className={cn('font-heading text-sm font-medium', className)} {...props} />
}

function PopoverDescription({
  className,
  ...props
}: React.ComponentProps<typeof PopoverDescriptionPrimitive>) {
  return <PopoverDescriptionPrimitive className={cn('text-muted-foreground', className)} {...props} />
}

export { Popover, PopoverContent, PopoverDescription, PopoverHeader, PopoverTitle, PopoverTrigger }
