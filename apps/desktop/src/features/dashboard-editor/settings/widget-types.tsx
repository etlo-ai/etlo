import type { ComponentType, SVGProps } from 'react'
import {
  AreaChartIcon,
  BarChartIcon,
  CohortIcon,
  FunnelIcon,
  KpiIcon,
  LineChartIcon,
  PieChartIcon,
  PivotIcon,
  ScatterIcon,
  TableIcon,
  WaterfallIcon,
} from '~/components/icons'
import type { WidgetType } from '~/lib/engine'

export interface WidgetTypeLook {
  Icon: ComponentType<SVGProps<SVGSVGElement>>
  label: string
  name: string
}

export const WIDGET_TYPE: Record<WidgetType, WidgetTypeLook> = {
  kpi: { Icon: KpiIcon, label: 'Number', name: 'Number' },
  bar: { Icon: BarChartIcon, label: 'Bar', name: 'Bar chart' },
  line: { Icon: LineChartIcon, label: 'Line', name: 'Line chart' },
  area: { Icon: AreaChartIcon, label: 'Area', name: 'Area chart' },
  pie: { Icon: PieChartIcon, label: 'Pie', name: 'Pie chart' },
  table: { Icon: TableIcon, label: 'Table', name: 'Table' },
  pivot: { Icon: PivotIcon, label: 'Pivot', name: 'Pivot table' },
  funnel: { Icon: FunnelIcon, label: 'Funnel', name: 'Funnel' },
  waterfall: { Icon: WaterfallIcon, label: 'Waterfall', name: 'Waterfall' },
  scatter: { Icon: ScatterIcon, label: 'Scatter', name: 'Scatter chart' },
  cohort: { Icon: CohortIcon, label: 'Cohort', name: 'Cohort' },
}
