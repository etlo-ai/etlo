import type { ReactNode } from 'react'
import { cn } from '~/lib/cn'

type PageBodyWidth = 'wide' | 'prose' | 'full'

interface PageBodyProps {
  width?: PageBodyWidth
  className?: string
  children: ReactNode
}

const WIDTH_CLASS: Record<PageBodyWidth, string> = {
  wide: 'mx-auto max-w-5xl',
  prose: 'mx-auto max-w-3xl',
  full: '',
}

export function PageBody({ width = 'wide', className, children }: PageBodyProps) {
  return (
    <div
      data-slot="page-body"
      data-width={width}
      className={cn(
        'flex w-full flex-col gap-6 p-6 *:data-[slot=page-title]:mb-2',
        WIDTH_CLASS[width],
        className,
      )}
    >
      {children}
    </div>
  )
}
