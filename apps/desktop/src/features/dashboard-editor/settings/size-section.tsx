import { ChipGroup, type ChipOption } from '~/components/ui/chip-group'
import { HEIGHT_LABEL } from '~/features/dashboard/blocks'
import { SettingsField, SettingsSection } from '~/features/dashboard-editor/settings/settings-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'
import type { BlockHeight, BlockWidth } from '~/lib/engine'

export const WIDTHS: ChipOption<BlockWidth>[] = [
  { value: 'quarter', label: '¼', tooltip: 'Quarter' },
  { value: 'third', label: '⅓', tooltip: 'Third' },
  { value: 'half', label: '½', tooltip: 'Half' },
  { value: 'two_thirds', label: '⅔', tooltip: 'Two thirds' },
  { value: 'full', label: 'Full', tooltip: 'Full width' },
]

const HEIGHTS: ChipOption<BlockHeight>[] = (['short', 'medium', 'tall'] as const).map((value) => ({
  value,
  label: HEIGHT_LABEL[value],
}))

export function SizeSection({ widget, set }: WidgetSectionProps) {
  return (
    <SettingsSection title="Size">
      <SettingsField label="Width">
        <ChipGroup
          aria-label="Width"
          fill
          value={widget.width}
          options={WIDTHS}
          onValueChange={(width) => set({ width })}
        />
      </SettingsField>
      <SettingsField label="Height">
        <ChipGroup
          aria-label="Height"
          fill
          value={widget.height}
          options={HEIGHTS}
          onValueChange={(height) => set({ height })}
        />
      </SettingsField>
    </SettingsSection>
  )
}
