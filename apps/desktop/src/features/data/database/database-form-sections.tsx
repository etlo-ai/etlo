import { SectionTitle } from '~/components/section'
import type { ReactNode } from 'react'
import { cn } from '~/lib/cn'
import { ChevronRightIcon, ShieldCheckIcon } from 'lucide-react'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { FOCUS_RING } from '~/components/ui/focus'
import { ItemLabel } from '~/components/ui/item'
import { RadioGroup, RadioGroupItem } from '~/components/ui/radio-group'
import type { Choice } from '~/features/connectors/choice-setting'
import type { ConfigField } from '~/features/connectors/setup-progress'
import {
  createNetworkSettingsStore,
  networkSettingsShown,
} from '~/features/data/database/network-settings-store'
import { useLocalStore, useStore } from '~/lib/effect-store'

export function FormSection({
  step,
  title,
  description,
  children,
}: {
  step: number
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section
      aria-label={title}
      className="flex flex-col gap-4 not-first:mt-2 not-first:border-t not-first:pt-6"
    >
      <header className="flex items-center gap-3">
        <span className="bg-muted text-muted-foreground grid size-5 shrink-0 place-items-center rounded-full text-2xs font-medium tabular-nums">
          {step}
        </span>
        <SectionTitle level={3}>{title}</SectionTitle>
        <p className="text-muted-foreground ml-auto truncate text-xs">{description}</p>
      </header>
      {children}
    </section>
  )
}

const COLUMNS_BY_COUNT = ['', '', 'sm:grid-cols-2', 'sm:grid-cols-3']

function rowColumns(fields: ConfigField[]) {
  if (fields.length === 2 && fields[1]?.type === 'number') return 'sm:grid-cols-[minmax(0,1fr)_7rem]'
  return COLUMNS_BY_COUNT[fields.length]
}

export function FieldRow({ fields, children }: { fields: ConfigField[]; children: ReactNode }) {
  return <div className={cn('grid items-start gap-4', rowColumns(fields))}>{children}</div>
}

export function NetworkSettings({
  summary,
  incomplete,
  bodyClassName = 'flex flex-col gap-4 px-3 pt-3 pb-4',
  children,
}: {
  summary: string
  incomplete: boolean
  bodyClassName?: string
  children: ReactNode
}) {
  const section = useLocalStore(createNetworkSettingsStore)
  const open = useStore(section)
  const shown = networkSettingsShown(open, incomplete)
  return (
    <Collapsible open={shown} onOpenChange={section.setOpen} className="rounded-lg border">
      <CollapsibleTrigger
        disabled={incomplete}
        className={cn(
          'group hover:bg-subtle flex w-full items-center gap-3 rounded-lg px-3 py-3 text-left text-xs disabled:hover:bg-transparent',
          FOCUS_RING,
        )}
      >
        <ShieldCheckIcon className="text-muted-foreground size-3.5 shrink-0" />
        <span className="shrink-0 font-medium">Network and TLS</span>
        <span className="text-muted-foreground ml-auto min-w-0 truncate">{summary}</span>
        <ChevronRightIcon className="text-muted-foreground size-3.5 shrink-0 transition-transform group-data-open:rotate-90" />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className={cn('border-t', bodyClassName)}>{children}</div>
      </CollapsibleContent>
    </Collapsible>
  )
}

export function ChoiceCards({
  field,
  offered,
  chosen,
  onChoose,
}: {
  field: ConfigField
  offered: Choice[]
  chosen: Choice | undefined
  onChoose: (value: string) => void
}) {
  return (
    <RadioGroup
      aria-label={field.label}
      className={cn('grid gap-2', offered.length === 2 && 'sm:grid-cols-2')}
      value={chosen?.value ?? ''}
      onValueChange={(value) => onChoose(String(value))}
    >
      {offered.map((choice) => (
        <ItemLabel
          key={choice.value}
          variant="outline"
          className="has-data-checked:border-primary has-data-checked:bg-muted flex-nowrap items-start rounded-lg text-xs"
        >
          <RadioGroupItem value={choice.value} />
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="font-medium">{choice.label}</span>
            {choice.description && <span className="text-muted-foreground">{choice.description}</span>}
          </span>
        </ItemLabel>
      ))}
    </RadioGroup>
  )
}
