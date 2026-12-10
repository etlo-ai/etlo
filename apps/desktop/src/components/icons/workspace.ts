import { createLucideIcon } from 'lucide-react'
import { ACCENT, ACCENT_FILL, SOLID_FILL } from './shared'

export const DashboardIcon = createLucideIcon('etlo-dashboard', [
  ['rect', { x: '4.25', y: '3.25', width: '15.5', height: '17.5', rx: '3', key: 'page' }],
  ['path', { d: 'M7.75 7.5h4.75', key: 'title' }],
  ['path', { d: 'M7.75 16.75l2.5-2.75 2.25 1.5 3.5-3.75v5Z', ...ACCENT_FILL, key: 'ground' }],
  ['path', { d: 'M7.75 16.75l2.5-2.75 2.25 1.5 3.5-3.75', key: 'line' }],
])

export const DataIcon = createLucideIcon('etlo-data', [
  ['ellipse', { cx: '12', cy: '6.25', rx: '7.5', ry: '2.75', ...ACCENT, key: 'top' }],
  ['path', { d: 'M4.5 6.25v11.5c0 1.52 3.36 2.75 7.5 2.75s7.5-1.23 7.5-2.75V6.25', key: 'body' }],
  ['path', { d: 'M4.5 12c0 1.52 3.36 2.75 7.5 2.75s7.5-1.23 7.5-2.75', key: 'mid' }],
])

export const MetricsIcon = createLucideIcon('etlo-metrics', [
  ['path', { d: 'M12 4.25a8.25 8.25 0 0 1 5.83 14.08L12 12.5Z', ...ACCENT_FILL, key: 'zone' }],
  ['path', { d: 'M6.17 18.33a8.25 8.25 0 1 1 11.66 0', key: 'arc' }],
  ['path', { d: 'M12 13l4-4', key: 'needle' }],
  ['circle', { cx: '12', cy: '13', r: '1.4', ...SOLID_FILL, key: 'hub' }],
])

export const ConnectorsIcon = createLucideIcon('etlo-connectors', [
  ['path', { d: 'M9 3.5v4', key: 'left-prong' }],
  ['path', { d: 'M15 3.5v4', key: 'right-prong' }],
  ['path', { d: 'M6 7.5h12v3.5a6 6 0 0 1-12 0V7.5Z', ...ACCENT, key: 'body' }],
  ['path', { d: 'M12 17v3.5', key: 'cord' }],
])

export const CommunityIcon = createLucideIcon('etlo-community', [
  ['circle', { cx: '9.25', cy: '7.5', r: '3', ...ACCENT, key: 'front-head' }],
  ['path', { d: 'M3.5 19.5a5.75 5.75 0 0 1 11.5 0Z', ...ACCENT, key: 'front-body' }],
  ['path', { d: 'M15.75 5a2.5 2.5 0 0 1 0 5', key: 'back-head' }],
  ['path', { d: 'M17.25 14.25a4 4 0 0 1 3.25 4v1.25', key: 'back-body' }],
])

export const HistoryIcon = createLucideIcon('etlo-history', [
  ['path', { d: 'M12.25 4.25A7.75 7.75 0 0 1 18.96 15.88L12.25 12Z', ...ACCENT_FILL, key: 'wedge' }],
  ['path', { d: 'M4.75 10a7.75 7.75 0 1 1 .79 5.88', key: 'ring' }],
  ['path', { d: 'M4.75 6.5V10h3.5', key: 'arrow' }],
  ['path', { d: 'M12.25 8v4l3 1.75', key: 'hands' }],
])

export const WorkspaceIcon = createLucideIcon('etlo-workspace', [
  [
    'path',
    {
      d: 'M3.5 8a3 3 0 0 1 3-3h3.2a2 2 0 0 1 1.6.8l1.1 1.45a1 1 0 0 0 .8.4H17.5a3 3 0 0 1 3 3v.35H3.5Z',
      ...ACCENT_FILL,
      key: 'tab',
    },
  ],
  [
    'path',
    {
      d: 'M3.5 8a3 3 0 0 1 3-3h3.2a2 2 0 0 1 1.6.8l1.1 1.45a1 1 0 0 0 .8.4H17.5a3 3 0 0 1 3 3v5.35a3 3 0 0 1-3 3h-11a3 3 0 0 1-3-3Z',
      key: 'frame',
    },
  ],
  ['path', { d: 'M3.5 11h17', key: 'fold' }],
])

export const AccountIcon = createLucideIcon('etlo-account', [
  ['circle', { cx: '12', cy: '7.5', r: '3.25', ...ACCENT, key: 'head' }],
  ['path', { d: 'M5.5 19.75a6.5 6.5 0 0 1 13 0Z', ...ACCENT, key: 'body' }],
])

export const SharingIcon = createLucideIcon('etlo-sharing', [
  ['circle', { cx: '6.5', cy: '12', r: '3', ...ACCENT, key: 'host' }],
  ['circle', { cx: '17.5', cy: '6.25', r: '2.5', key: 'peer-top' }],
  ['circle', { cx: '17.5', cy: '17.75', r: '2.5', key: 'peer-bottom' }],
  ['path', { d: 'M9.15 10.6 15.3 7.4', key: 'link-top' }],
  ['path', { d: 'M9.15 13.4 15.3 16.6', key: 'link-bottom' }],
])

export const MembersIcon = createLucideIcon('etlo-members', [
  ['rect', { x: '3.5', y: '4.5', width: '17', height: '15', rx: '3', key: 'card' }],
  ['circle', { cx: '9', cy: '10.25', r: '2', ...ACCENT, key: 'head' }],
  ['path', { d: 'M6.25 16a2.75 2.75 0 0 1 5.5 0', key: 'shoulders' }],
  ['path', { d: 'M14.25 10h3', key: 'line-1' }],
  ['path', { d: 'M14.25 13.75h2.25', key: 'line-2' }],
])

export const EngineIcon = createLucideIcon('etlo-engine', [
  ['path', { d: 'M4 12V7.5a3 3 0 0 1 3-3h10a3 3 0 0 1 3 3V12Z', ...ACCENT_FILL, key: 'top-bay' }],
  ['rect', { x: '4', y: '4.5', width: '16', height: '15', rx: '3', key: 'chassis' }],
  ['path', { d: 'M4 12h16', key: 'divider' }],
  ['circle', { cx: '8.25', cy: '8.25', r: '1.15', ...SOLID_FILL, key: 'led-1' }],
  ['circle', { cx: '8.25', cy: '15.75', r: '1.15', ...SOLID_FILL, key: 'led-2' }],
])

export const DocumentIcon = createLucideIcon('etlo-document', [
  ['path', { d: 'M4.25 8V6.25a3 3 0 0 1 3-3h9.5a3 3 0 0 1 3 3V8Z', ...ACCENT_FILL, key: 'header' }],
  ['rect', { x: '4.25', y: '3.25', width: '15.5', height: '17.5', rx: '3', key: 'page' }],
  ['path', { d: 'M4.25 8h15.5', key: 'rule' }],
  ['path', { d: 'M7.75 12.25h8.5', key: 'line-1' }],
  ['path', { d: 'M7.75 16h5.5', key: 'line-2' }],
])

export const StarIcon = createLucideIcon('etlo-star', [
  [
    'path',
    {
      d: 'M11.15 4.95 C11.5 4.2 12.5 4.2 12.85 4.95 L14.55 8.55 L18.5 9.1 C19.35 9.22 19.68 10.25 19.06 10.84 L16.18 13.6 L16.88 17.52 C17.02 18.36 16.14 19 15.38 18.6 L12 16.75 L8.62 18.6 C7.86 19 6.98 18.36 7.12 17.52 L7.82 13.6 L4.94 10.84 C4.32 10.25 4.65 9.22 5.5 9.1 L9.45 8.55 Z',
      ...ACCENT,
      key: 'star',
    },
  ],
])
