import type { ReactNode } from 'react'

interface PageTitleProps {
  children: ReactNode
  eyebrow?: ReactNode
  description?: ReactNode
  actions?: ReactNode
}

export function PageTitle({ children, eyebrow, description, actions }: PageTitleProps) {
  return (
    <header data-slot="page-title" className="flex min-w-0 flex-col gap-1.5">
      {eyebrow && (
        <div className="text-muted-foreground flex min-w-0 items-center gap-1.5 text-xs">{eyebrow}</div>
      )}
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <h1 className="font-heading min-w-0 text-2xl font-medium tracking-[-0.01em] text-balance">
          {children}
        </h1>
        {actions && <div className="ms-auto flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
      </div>
      {description && (
        <p className="text-muted-foreground max-w-2xl text-ui text-pretty whitespace-pre-line">
          {description}
        </p>
      )}
    </header>
  )
}
