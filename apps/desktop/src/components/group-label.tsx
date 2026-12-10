import type { ReactNode } from 'react'
import { cn } from '~/lib/cn'

interface GroupLabelProps {
  children: ReactNode
  count?: number
  as?: 'div' | 'h3'
  className?: string
}

export function GroupLabel({ children, count, as: Tag = 'div', className }: GroupLabelProps) {
  return (
    <Tag data-slot="group-label" className={cn('text-muted-foreground text-xs font-medium', className)}>
      {children}
      {count !== undefined && <span className="ms-1.5 font-normal tabular-nums">{count}</span>}
    </Tag>
  )
}
