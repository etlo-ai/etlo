import { createContext, useContext, useRef, useState } from 'react'
import type * as React from 'react'
import * as TooltipPrimitive from '@ui-sdk/react/tooltip'
import { POPUP_MOTION } from '~/components/ui/surface'
import { lineUnderPointer } from '~/components/ui/tooltip-line'
import { cn } from '~/lib/cn'

type Anchor = React.ComponentProps<typeof TooltipPrimitive.TooltipContent>['anchor']

function anchorAtPointer(trigger: Element, pointer?: { clientX: number; clientY: number }): Anchor {
  const line = lineUnderPointer([...trigger.getClientRects()], pointer)
  if (line === undefined) return trigger
  return {
    getBoundingClientRect: () => trigger.getClientRects()[line] ?? trigger.getBoundingClientRect(),
  }
}

interface TooltipAnchorContextValue {
  anchor: Anchor
  remember: (next: Anchor, trigger: Element) => void
}

const AnchorContext = createContext<TooltipAnchorContextValue>({
  anchor: null,
  remember: () => {},
})

// UI SDK: tooltips group without a provider. While one is open, or closed under 400ms ago, the next opens at once
// with `data-instant`, so only the first in a row waits for the delay.
const OPEN_DELAY_MS = 400

function Tooltip({
  delay = OPEN_DELAY_MS,
  onOpenChange,
  truncatedOnly = false,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.Tooltip> & { truncatedOnly?: boolean }) {
  const pendingAnchor = useRef<Anchor>(null)
  const fits = useRef(false)
  const [anchor, setAnchor] = useState<Anchor>(null)
  return (
    <AnchorContext.Provider
      value={{
        anchor,
        remember: (next, trigger) => {
          pendingAnchor.current = next
          fits.current = trigger.scrollWidth <= trigger.clientWidth
        },
      }}
    >
      <TooltipPrimitive.Tooltip
        delay={delay}
        onOpenChange={(open, details) => {
          if (open && truncatedOnly && fits.current) {
            details.cancel()
            return
          }
          if (open) setAnchor(pendingAnchor.current)
          onOpenChange?.(open, details)
        }}
        {...props}
      />
    </AnchorContext.Provider>
  )
}

function TooltipTrigger({
  onPointerEnter,
  onFocus,
  ...props
}: React.ComponentProps<typeof TooltipPrimitive.TooltipTrigger>) {
  const { remember } = useContext(AnchorContext)
  return (
    <TooltipPrimitive.TooltipTrigger
      data-tooltip-trigger=""
      onPointerEnter={(event) => {
        remember(anchorAtPointer(event.currentTarget, event), event.currentTarget)
        onPointerEnter?.(event)
      }}
      onFocus={(event) => {
        remember(anchorAtPointer(event.currentTarget), event.currentTarget)
        onFocus?.(event)
      }}
      {...props}
    />
  )
}

function TooltipContent({
  className,
  side = 'top',
  sideOffset = 6,
  align = 'center',
  alignOffset = 0,
  anchor: explicitAnchor,
  children,
  ...props
}: Omit<React.ComponentProps<typeof TooltipPrimitive.TooltipContent>, 'children'> & {
  children?: React.ReactNode
}) {
  const { anchor: lineAnchor } = useContext(AnchorContext)
  return (
    <TooltipPrimitive.TooltipContent
      anchor={explicitAnchor ?? lineAnchor}
      align={align}
      alignOffset={alignOffset}
      side={side}
      sideOffset={sideOffset}
      className={cn(
        POPUP_MOTION,
        'inline-flex w-fit max-w-xs items-center gap-1.5 rounded-md bg-invert px-3 py-1.5 font-sans text-xs font-normal tracking-normal text-invert-foreground dark:bg-popover dark:text-popover-foreground dark:shadow-md dark:ring-1 dark:ring-popover-outline has-data-[slot=kbd]:pr-1.5 data-instant:animate-none',
        className,
      )}
      {...props}
    >
      {children}
    </TooltipPrimitive.TooltipContent>
  )
}

export { Tooltip, TooltipTrigger, TooltipContent }
