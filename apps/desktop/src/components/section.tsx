import type { ComponentProps, ReactNode } from 'react'
import { cn } from '~/lib/cn'

interface SectionProps {
  title: string
  count?: number
  description?: ReactNode
  action?: ReactNode
  children: ReactNode
}

interface SectionTitleProps extends ComponentProps<'h2'> {
  level?: 2 | 3
}

export function SectionTitle({ level = 2, className, ...props }: SectionTitleProps) {
  const Heading = level === 2 ? 'h2' : 'h3'
  return <Heading className={cn('font-heading text-sm font-medium', className)} {...props} />
}

export function Section({ title, count, description, action, children }: SectionProps) {
  return (
    <section className="flex flex-col gap-3">
      <div className="flex items-baseline justify-between gap-4">
        <SectionTitle className="shrink-0">
          {title}
          {count !== undefined && (
            <span className="text-muted-foreground ms-1.5 font-normal tabular-nums">{count}</span>
          )}
        </SectionTitle>
        <div className="flex min-w-0 items-baseline gap-3">
          {description && <p className="text-muted-foreground truncate text-xs">{description}</p>}
          {action && <div className="flex shrink-0 items-center gap-2">{action}</div>}
        </div>
      </div>
      {children}
    </section>
  )
}
