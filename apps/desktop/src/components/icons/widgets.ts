import { createLucideIcon } from 'lucide-react'
import { ACCENT, ACCENT_FILL } from './shared'

export const KpiIcon = createLucideIcon('etlo-kpi', [
  ['rect', { x: '3', y: '4.5', width: '18', height: '15', rx: '3.5', key: 'frame' }],
  ['path', { d: 'M7 9h4', key: 'label' }],
  ['rect', { x: '7', y: '12.5', width: '7', height: '3.5', rx: '1.25', ...ACCENT_FILL, key: 'value' }],
  ['path', { d: 'm15.5 15.5 1.75-1.75L19 15.5', strokeWidth: 1.75, key: 'delta' }],
])

export const BarChartIcon = createLucideIcon('etlo-bar-chart', [
  ['path', { d: 'M3 20.5h18', key: 'axis' }],
  ['path', { d: 'M4.5 20.5V13a1.5 1.5 0 0 1 3 0v7.5', key: 'bar-1' }],
  ['path', { d: 'M10.5 20.5V6a1.5 1.5 0 0 1 3 0v14.5', ...ACCENT, key: 'bar-2' }],
  ['path', { d: 'M16.5 20.5V10a1.5 1.5 0 0 1 3 0v10.5', key: 'bar-3' }],
])

export const LineChartIcon = createLucideIcon('etlo-line-chart', [
  ['path', { d: 'M3 20.5h18', key: 'axis' }],
  ['path', { d: 'M4 15.5 8.5 11l4 3L18 7.5', key: 'line' }],
  ['circle', { cx: '19.5', cy: '6', r: '2', ...ACCENT, key: 'end' }],
])

export const AreaChartIcon = createLucideIcon('etlo-area-chart', [
  ['path', { d: 'M4 15.5 8.5 11l4 3L20 6.5v14H4Z', ...ACCENT_FILL, key: 'area' }],
  ['path', { d: 'M4 15.5 8.5 11l4 3L20 6.5', key: 'line' }],
  ['path', { d: 'M3 20.5h18', key: 'axis' }],
])

export const PieChartIcon = createLucideIcon('etlo-pie-chart', [
  ['path', { d: 'M11 13 18.39 16.06A8 8 0 1 1 11 5Z', key: 'base' }],
  ['path', { d: 'M13.25 10.75V2.75a8 8 0 0 1 7.39 11.06Z', ...ACCENT, key: 'slice' }],
])

export const PivotIcon = createLucideIcon('etlo-pivot', [
  ['path', { d: 'M3 9V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2Z', ...ACCENT_FILL, key: 'header' }],
  ['path', { d: 'M3 9h6v11H6a3 3 0 0 1-3-3Z', ...ACCENT_FILL, key: 'stub' }],
  ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '3', key: 'frame' }],
  ['path', { d: 'M3 9h18', key: 'row-1' }],
  ['path', { d: 'M9 4v16', key: 'col-1' }],
  ['path', { d: 'M9 14.5h12', key: 'row-2' }],
  ['path', { d: 'M15 9v11', key: 'col-2' }],
])

export const CohortIcon = createLucideIcon('etlo-cohort', [
  ['path', { d: 'M3 7a3 3 0 0 1 3-3h3v16H6a3 3 0 0 1-3-3Z', ...ACCENT_FILL, key: 'stub' }],
  ['path', { d: 'M6 4h12a3 3 0 0 1 3 3v2h-6v5.5H9V20H6a3 3 0 0 1-3-3V7a3 3 0 0 1 3-3Z', key: 'frame' }],
  ['path', { d: 'M3 9h12', key: 'row-1' }],
  ['path', { d: 'M3 14.5h6', key: 'row-2' }],
  ['path', { d: 'M9 4v10.5', key: 'col-1' }],
  ['path', { d: 'M15 4v5', key: 'col-2' }],
])

export const FunnelIcon = createLucideIcon('etlo-funnel', [
  ['rect', { x: '3', y: '3.5', width: '18', height: '3', rx: '1.5', key: 'top' }],
  ['rect', { x: '6', y: '10.5', width: '12', height: '3', rx: '1.5', ...ACCENT, key: 'mid' }],
  ['rect', { x: '9', y: '17.5', width: '6', height: '3', rx: '1.5', key: 'bottom' }],
])

export const WaterfallIcon = createLucideIcon('etlo-waterfall', [
  ['path', { d: 'M3 20.5h18', key: 'axis' }],
  ['path', { d: 'M4.5 20.5V11.5a1.5 1.5 0 0 1 3 0v9', key: 'start' }],
  ['rect', { x: '10.5', y: '4.5', width: '3', height: '5.5', rx: '1.5', ...ACCENT, key: 'delta' }],
  ['path', { d: 'M16.5 20.5V6a1.5 1.5 0 0 1 3 0v14.5', key: 'end' }],
])

export const ScatterIcon = createLucideIcon('etlo-scatter', [
  ['path', { d: 'M3 20.5h18', key: 'axis' }],
  ['circle', { cx: '6.5', cy: '15', r: '1.5', key: 'dot-1' }],
  ['circle', { cx: '11', cy: '9.5', r: '1.5', key: 'dot-2' }],
  ['circle', { cx: '14.5', cy: '15.5', r: '1.5', key: 'dot-3' }],
  ['circle', { cx: '17.5', cy: '6.5', r: '3', ...ACCENT, key: 'dot-4' }],
])
