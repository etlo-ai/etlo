import type { ReactNode } from 'react'

interface KeyValueRowProps {
  label: string
  children: ReactNode
}

export function KeyValueRow({ label, children }: KeyValueRowProps) {
  return (
    <div data-slot="key-value-row" className="flex items-baseline gap-4 py-1">
      <span className="text-muted-foreground w-28 shrink-0 text-xs">{label}</span>
      <span className="min-w-0 flex-1 text-ui break-words">{children}</span>
    </div>
  )
}
