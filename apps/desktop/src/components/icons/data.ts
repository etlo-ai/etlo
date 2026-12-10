import { createLucideIcon } from 'lucide-react'
import { ACCENT, ACCENT_FILL, SOLID_FILL } from './shared'

export const TableIcon = createLucideIcon('etlo-table', [
  ['path', { d: 'M3 9.5V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v2.5Z', ...ACCENT_FILL, key: 'header' }],
  ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '3', key: 'frame' }],
  ['path', { d: 'M3 9.5h18', key: 'row-1' }],
  ['path', { d: 'M3 14.75h18', key: 'row-2' }],
  ['path', { d: 'M10 9.5V20', key: 'col' }],
])

export const ModelIcon = createLucideIcon('etlo-model', [
  ['path', { d: 'M12 3.5 20.5 8 12 12.5 3.5 8Z', ...ACCENT, key: 'top' }],
  ['path', { d: 'M3.5 12.5 12 17 20.5 12.5', key: 'mid' }],
  ['path', { d: 'M3.5 16.5 12 21 20.5 16.5', key: 'bottom' }],
])

export const SqlIcon = createLucideIcon('etlo-sql', [
  ['path', { d: 'M3 8.5V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v1.5Z', ...ACCENT_FILL, key: 'bar' }],
  ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '3', key: 'frame' }],
  ['path', { d: 'M3 8.5h18', key: 'divider' }],
  ['path', { d: 'm7.5 12.25 2.5 2-2.5 2', key: 'chevron' }],
  ['path', { d: 'M12.75 16.25h3.75', key: 'cursor' }],
])

export const LineageIcon = createLucideIcon('etlo-lineage', [
  ['circle', { cx: '7', cy: '6.5', r: '2.5', key: 'root-node' }],
  ['circle', { cx: '7', cy: '17.5', r: '2.5', key: 'base-node' }],
  ['circle', { cx: '17', cy: '7.5', r: '3', ...ACCENT, key: 'branch-node' }],
  ['path', { d: 'M7 9v6', key: 'trunk' }],
  ['path', { d: 'M17 10.5v1a4 4 0 0 1-4 4H9.5', key: 'branch' }],
])

export const DerivedIcon = createLucideIcon('etlo-derived', [
  ['circle', { cx: '7', cy: '6.5', r: '2.5', key: 'source-node' }],
  ['circle', { cx: '16.75', cy: '16.75', r: '3', ...ACCENT, key: 'derived-node' }],
  ['path', { d: 'M7 9v10', key: 'trunk' }],
  ['path', { d: 'M7 9.5c0 4.25 2.5 7.25 6.75 7.25', key: 'merge' }],
])

export const LiveValueIcon = createLucideIcon('etlo-live-value', [
  ['rect', { x: '3', y: '5.75', width: '18', height: '12.5', rx: '4', ...ACCENT, key: 'chip' }],
  ['circle', { cx: '7.5', cy: '12', r: '1.4', ...SOLID_FILL, key: 'dot' }],
  ['path', { d: 'm11 14 2-2.75 1.85 1.5 2.4-3', key: 'spark' }],
])

export const ModelCheckIcon = createLucideIcon('etlo-model-check', [
  [
    'path',
    {
      d: 'M12 3.25 19.5 6v5.25c0 4.4-3.15 8.1-7.5 9.5-4.35-1.4-7.5-5.1-7.5-9.5V6Z',
      ...ACCENT,
      key: 'shield',
    },
  ],
  ['path', { d: 'm9 12.25 2 2 4-4.25', key: 'check' }],
])

export const ModelCheckAlertIcon = createLucideIcon('etlo-model-check-alert', [
  [
    'path',
    {
      d: 'M12 3.25 19.5 6v5.25c0 4.4-3.15 8.1-7.5 9.5-4.35-1.4-7.5-5.1-7.5-9.5V6Z',
      ...ACCENT,
      key: 'shield',
    },
  ],
  ['path', { d: 'M12 8.25v4', key: 'stem' }],
  ['circle', { cx: '12', cy: '15.5', r: '1.05', ...SOLID_FILL, key: 'dot' }],
])

export const RowsIcon = createLucideIcon('etlo-rows', [
  ['rect', { x: '3.5', y: '9.5', width: '17', height: '5', ...ACCENT_FILL, key: 'band' }],
  ['rect', { x: '3.5', y: '4.25', width: '17', height: '15.5', rx: '3', key: 'frame' }],
  ['path', { d: 'M3.5 9.5h17', key: 'row-1' }],
  ['path', { d: 'M3.5 14.5h17', key: 'row-2' }],
])

export const ExploreIcon = createLucideIcon('etlo-explore', [
  ['circle', { cx: '12', cy: '12', r: '8', key: 'ring' }],
  ['path', { d: 'm15.25 8.75-1.75 4.75-4.75 1.75 1.75-4.75Z', ...ACCENT, key: 'needle' }],
])
