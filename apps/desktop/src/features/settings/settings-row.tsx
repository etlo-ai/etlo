import type { ReactNode } from 'react'
import { Section } from '~/components/section'
import { Card } from '~/components/ui/card'
import { Skeleton } from '~/components/ui/skeleton'

interface SettingsGroupProps {
  title: string
  note?: ReactNode
  action?: ReactNode
  children: ReactNode
}

export function SettingsGroup({ title, note, action, children }: SettingsGroupProps) {
  return (
    <div data-slot="settings-group" className="px-6">
      <Section title={title} action={action}>
        <Card className="divide-divider -mx-6 gap-0 divide-y py-0">{children}</Card>
        {note && <p className="text-muted-foreground text-xs text-pretty">{note}</p>}
      </Section>
    </div>
  )
}

interface SettingsRowProps {
  title: ReactNode
  description?: ReactNode
  children?: ReactNode
}

export function SettingsRow({ title, description, children }: SettingsRowProps) {
  return (
    <div data-slot="settings-row" className="flex items-center gap-6 px-6 py-4">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="text-ui font-medium">{title}</div>
        {description && (
          <p className="text-muted-foreground max-w-xl text-xs leading-normal break-words">{description}</p>
        )}
      </div>
      {children && <div className="flex shrink-0 flex-col items-end gap-2">{children}</div>}
    </div>
  )
}

export function SettingsRowActions({ children }: { children: ReactNode }) {
  return <div className="flex items-center gap-3">{children}</div>
}

export function SettingsValue({ children }: { children: ReactNode }) {
  return <span className="text-muted-foreground text-ui">{children}</span>
}

type SkeletonControl = 'none' | 'value' | 'switch' | 'field'

const CONTROL_SKELETON: Record<Exclude<SkeletonControl, 'none'>, string> = {
  value: 'h-3 w-16',
  switch: 'h-5 w-8 rounded-full',
  field: 'h-7.5 w-48 rounded-md',
}

interface SettingsRowsSkeletonProps {
  rows: number
  control: SkeletonControl
}

export function SettingsRowsSkeleton({ rows, control }: SettingsRowsSkeletonProps) {
  return Array.from({ length: rows }, (_, index) => (
    <div
      key={index}
      data-slot="settings-row-skeleton"
      role={index === 0 ? 'status' : undefined}
      aria-label={index === 0 ? 'Loading' : undefined}
      aria-hidden={index === 0 ? undefined : true}
      className="flex items-center gap-6 px-6 py-4"
    >
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex h-5 items-center">
          <Skeleton className="h-3 w-32" />
        </div>
        <div className="flex h-4.5 items-center">
          <Skeleton className="h-2.5 w-64" />
        </div>
      </div>
      {control !== 'none' && <Skeleton className={CONTROL_SKELETON[control]} />}
    </div>
  ))
}
