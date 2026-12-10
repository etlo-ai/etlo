import * as React from 'react'
import { cn } from '~/lib/cn'

export function SidebarPane({ className, ...props }: React.ComponentProps<'div'>) {
  return (
    <div
      data-slot="sidebar-pane"
      className={cn(
        'flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background md:mr-1.5 md:mb-1.5 md:rounded-xl md:border',
        className,
      )}
      {...props}
    />
  )
}
