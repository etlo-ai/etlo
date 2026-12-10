import type * as React from 'react'
import { Separator as SeparatorPrimitive } from '@ui-sdk/react/separator'
import { cn } from '~/lib/cn'

const EXPLICIT_HEIGHT = /(?:^|\s)(?:data-vertical:)?h-\S+/

function Separator({
  className,
  orientation = 'horizontal',
  ...props
}: React.ComponentProps<typeof SeparatorPrimitive>) {
  const stretchVertical = typeof className !== 'string' || !EXPLICIT_HEIGHT.test(className)
  return (
    <SeparatorPrimitive
      orientation={orientation}
      className={cn(
        'shrink-0 bg-border data-horizontal:h-px data-horizontal:w-full data-vertical:w-px',
        stretchVertical && 'data-vertical:self-stretch',
        className,
      )}
      {...props}
    />
  )
}

export { Separator }
