import { AxisSection } from '~/features/dashboard-editor/settings/axis-section'
import { ChartTypeSection } from '~/features/dashboard-editor/settings/chart-type-section'
import { ColorsSection } from '~/features/dashboard-editor/settings/colors-section'
import { DisplaySection } from '~/features/dashboard-editor/settings/display-section'
import { KpiSection } from '~/features/dashboard-editor/settings/kpi-section'
import { NumbersSection } from '~/features/dashboard-editor/settings/numbers-section'
import { SeriesSection } from '~/features/dashboard-editor/settings/series-section'
import { SizeSection } from '~/features/dashboard-editor/settings/size-section'
import { TableColumnsSection } from '~/features/dashboard-editor/table/table-columns-section'
import { TableRowsSection } from '~/features/dashboard-editor/table/table-rows-section'
import type { WidgetSectionProps } from '~/features/dashboard-editor/settings/widget-settings'

export function StyleTab(props: WidgetSectionProps) {
  return (
    <>
      <ChartTypeSection {...props} />
      <ColorsSection {...props} />
      <SeriesSection {...props} />
      <KpiSection {...props} />
      <TableColumnsSection {...props} />
      <TableRowsSection {...props} />
      <SizeSection {...props} />
      <DisplaySection {...props} />
      <NumbersSection {...props} />
      <AxisSection {...props} />
    </>
  )
}
