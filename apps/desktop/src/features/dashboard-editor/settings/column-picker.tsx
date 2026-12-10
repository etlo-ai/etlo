import type { ComponentType } from 'react'
import { CalendarClockIcon, HashIcon, ToggleLeftIcon, TypeIcon } from 'lucide-react'
import { CalendarIcon, HelpIcon } from '~/components/icons'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '~/components/ui/select'
import type { ColumnKind } from '~/lib/engine'

export const KIND_LABEL: Record<ColumnKind, string> = {
  number: 'Number',
  string: 'Text',
  boolean: 'Yes or no',
  date: 'Date',
  timestamp: 'Date and time',
  other: 'Other',
}

export const KIND_ICON: Record<ColumnKind, ComponentType<{ className?: string }>> = {
  number: HashIcon,
  string: TypeIcon,
  boolean: ToggleLeftIcon,
  date: CalendarIcon,
  timestamp: CalendarClockIcon,
  other: HelpIcon,
}

export interface ColumnChoice {
  name: string
  kind: ColumnKind
  problem: string | null
}

interface ColumnPickerProps {
  value: string | undefined
  onValueChange: (value: string | undefined) => void
  choices: readonly ColumnChoice[]
  none?: string
  'aria-label': string
}

const NONE = '__none'

export function ColumnPicker({ value, onValueChange, choices, none, ...props }: ColumnPickerProps) {
  const items = [
    ...(none ? [{ value: NONE, label: none }] : []),
    ...choices.map((choice) => ({ value: choice.name, label: choice.name })),
  ]
  return (
    <Select
      items={items}
      value={value ?? NONE}
      onValueChange={(next) => {
        if (typeof next === 'string') onValueChange(next === NONE ? undefined : next)
      }}
    >
      <SelectTrigger aria-label={props['aria-label']} className="w-44 font-mono">
        <SelectValue />
      </SelectTrigger>
      <SelectContent alignItemWithTrigger={false} align="end" className="w-auto max-w-72">
        {none && <SelectItem value={NONE}>{none}</SelectItem>}
        {choices.map((choice) => (
          <ColumnItem key={choice.name} choice={choice} />
        ))}
      </SelectContent>
    </Select>
  )
}

function ColumnItem({ choice }: { choice: ColumnChoice }) {
  const Icon = KIND_ICON[choice.kind]
  return (
    <SelectItem value={choice.name} disabled={choice.problem !== null}>
      <Icon aria-hidden className="text-muted-foreground mt-1 self-start" />
      <span className="flex min-w-0 flex-col items-start gap-0.5">
        <span className="flex items-baseline gap-2">
          <span className="font-mono">{choice.name}</span>
          <span className="text-muted-foreground text-2xs">{KIND_LABEL[choice.kind]}</span>
        </span>
        {choice.problem && (
          <span className="text-muted-foreground text-xs whitespace-normal">{choice.problem}</span>
        )}
      </span>
    </SelectItem>
  )
}
