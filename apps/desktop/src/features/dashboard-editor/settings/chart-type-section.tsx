import { CHIP_CLASS } from '~/components/ui/chip-group'
import { ToggleGroup, ToggleGroupItem } from '~/components/ui/toggle-group'
import { offeredTypes, retype } from '~/features/dashboard-editor/settings/chart-style'
import { SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import { WIDGET_TYPE } from '~/features/dashboard-editor/settings/widget-types'
import type { WidgetType } from '~/lib/engine'
import { cn } from '~/lib/cn'

interface ChartTypeTilesProps {
  types: WidgetType[]
  type: WidgetType
  onPick: (type: WidgetType) => void
}

export function ChartTypeTiles({ types, type, onPick }: ChartTypeTilesProps) {
  return (
    <ToggleGroup
      aria-label="Chart type"
      value={[type]}
      onValueChange={(next) => {
        // UI SDK: pressing the pressed tile again gives an empty `next`, which leaves the type as it is.
        const [picked] = next as WidgetType[]
        if (picked) onPick(picked)
      }}
      className="grid w-full grid-cols-3 gap-2"
    >
      {types.map((one) => {
        const { Icon, label } = WIDGET_TYPE[one]
        return (
          <ToggleGroupItem
            key={one}
            value={one}
            className={cn(CHIP_CLASS, 'h-16 w-full flex-col gap-1.5 text-xs [&_svg]:size-5')}
          >
            <Icon />
            {label}
          </ToggleGroupItem>
        )
      })}
    </ToggleGroup>
  )
}

export function ChartTypeSection({ widget, data, set }: WidgetSectionProps) {
  const types = offeredTypes(widget, data)
  if (types.length < 2) return null
  return (
    <SettingsSection title="Chart type">
      <ChartTypeTiles types={types} type={widget.type} onPick={(type) => set(retype(widget, type))} />
    </SettingsSection>
  )
}
