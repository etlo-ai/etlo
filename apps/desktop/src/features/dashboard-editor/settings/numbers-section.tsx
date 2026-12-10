import { ChevronRightIcon } from 'lucide-react'
import { GroupLabel } from '~/components/group-label'
import { ItemButton } from '~/components/ui/item'
import { cn } from '~/lib/cn'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '~/components/ui/collapsible'
import { NumberControls } from '~/features/dashboard-editor/settings/number-controls'
import {
  defaultFormat,
  inheritsWidgetNumbers,
  numberColumns,
  overrideSummary,
  ownNumbers,
  widgetNumbers,
  withColumnNumbers,
} from '~/features/dashboard-editor/settings/number-options'
import { SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import { createDisclosureStore } from '~/features/dashboard-editor/settings/settings-stores'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { useLocalStore, useStore } from '~/lib/effect-store'

export function NumbersSection({ widget, set }: WidgetSectionProps) {
  const columns = numberColumns(widget)
  const description =
    widget.type === 'kpi'
      ? 'How the number prints, and the earlier value and goal beside it.'
      : 'How values print here: on the chart, in tooltips and in tables.'
  return (
    <SettingsSection title="Numbers" description={description}>
      <NumberControls
        value={widgetNumbers(widget)}
        defaultFormat={defaultFormat(widget.type)}
        onChange={(next, options) => set(widgetNumbers({ ...widget, ...next }), options)}
        mergeKey={widget.id}
      />
      {columns.length > 0 && (
        <div className="flex flex-col gap-2">
          <GroupLabel as="h3">Per column</GroupLabel>
          <div className="-mx-3 flex flex-col">
            {columns.map((name) => (
              <ColumnNumbers key={name} widget={widget} name={name} set={set} />
            ))}
          </div>
        </div>
      )}
    </SettingsSection>
  )
}

function ColumnNumbers({ widget, name, set }: Pick<WidgetSectionProps, 'widget' | 'set'> & { name: string }) {
  const disclosure = useLocalStore(createDisclosureStore)
  const open = useStore(disclosure)
  const own = ownNumbers(widget.columns, name)
  const inherits = inheritsWidgetNumbers(widget, name)
  return (
    <Collapsible
      open={open}
      onOpenChange={disclosure.setOpen}
      className={cn('rounded-lg', open && 'bg-subtle pb-3')}
    >
      <CollapsibleTrigger render={<ItemButton size="list" />}>
        <span className="truncate">{widget.columns?.[name]?.label ?? name}</span>
        <span className="text-muted-foreground ml-auto shrink-0 text-xs">
          {overrideSummary(own, { inherits })}
        </span>
        <ChevronRightIcon
          className={cn('text-faint-foreground size-3.5 shrink-0 transition-transform', open && 'rotate-90')}
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="px-3 pt-2">
        <NumberControls
          value={own}
          inherited={inherits ? widgetNumbers(widget) : undefined}
          defaultFormat={defaultFormat(widget.type)}
          onChange={(next, options) =>
            set({ columns: withColumnNumbers(widget.columns, name, next) }, options)
          }
          mergeKey={`${widget.id}.columns.${name}`}
        />
      </CollapsibleContent>
    </Collapsible>
  )
}
