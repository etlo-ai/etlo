import { createLucideIcon } from 'lucide-react'
import { ACCENT, ACCENT_FILL, SOLID_FILL } from './shared'

export const FilterIcon = createLucideIcon('etlo-filter', [
  [
    'path',
    {
      d: 'M5 4h14a1.5 1.5 0 0 1 1.15 2.46L18.4 8.5H5.6L3.85 6.46A1.5 1.5 0 0 1 5 4Z',
      ...ACCENT_FILL,
      key: 'mouth',
    },
  ],
  [
    'path',
    {
      d: 'M5 4h14a1.5 1.5 0 0 1 1.15 2.46L14.5 13v5.4a1 1 0 0 1-.55.9l-3 1.5a1 1 0 0 1-1.45-.9V13L3.85 6.46A1.5 1.5 0 0 1 5 4Z',
      key: 'body',
    },
  ],
  ['path', { d: 'M5.6 8.5h12.8', key: 'rim' }],
])

export const DataSettingsIcon = createLucideIcon('etlo-data-settings', [
  ['rect', { x: '9', y: '9.5', width: '6', height: '10.5', ...ACCENT_FILL, key: 'column' }],
  ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '3', key: 'frame' }],
  ['path', { d: 'M3 9.5h18', key: 'header' }],
  ['path', { d: 'M9 9.5V20', key: 'col-1' }],
  ['path', { d: 'M15 9.5V20', key: 'col-2' }],
])

export const StyleIcon = createLucideIcon('etlo-style', [
  [
    'path',
    {
      d: 'M12 3a9 9 0 1 0 0 18c1.1 0 1.7-.8 1.7-1.7 0-.4-.2-.8-.5-1.1-.3-.3-.5-.7-.5-1.2 0-.9.8-1.7 1.7-1.7H16a5 5 0 0 0 5-5C21 6.6 17 3 12 3Z',
      key: 'palette',
    },
  ],
  ['circle', { cx: '7.5', cy: '11', r: '1.6', fill: 'var(--chart-1)', stroke: 'none', key: 'swatch-1' }],
  ['circle', { cx: '10', cy: '7', r: '1.6', fill: 'var(--chart-2)', stroke: 'none', key: 'swatch-2' }],
  ['circle', { cx: '14.5', cy: '6.8', r: '1.6', fill: 'var(--chart-3)', stroke: 'none', key: 'swatch-3' }],
  ['circle', { cx: '17.3', cy: '10.3', r: '1.6', fill: 'var(--chart-4)', stroke: 'none', key: 'swatch-4' }],
])

export const BehaviourIcon = createLucideIcon('etlo-behaviour', [
  ['rect', { x: '3', y: '6.5', width: '18', height: '11', rx: '5.5', ...ACCENT, key: 'track' }],
  ['circle', { cx: '15.5', cy: '12', r: '3', ...SOLID_FILL, key: 'thumb' }],
])

export const CardsIcon = createLucideIcon('etlo-cards', [
  ['rect', { x: '3.5', y: '4', width: '7', height: '6.5', rx: '2', ...ACCENT, key: 'top-left' }],
  ['rect', { x: '13.5', y: '4', width: '7', height: '6.5', rx: '2', key: 'top-right' }],
  ['rect', { x: '3.5', y: '13.5', width: '7', height: '6.5', rx: '2', key: 'bottom-left' }],
  ['rect', { x: '13.5', y: '13.5', width: '7', height: '6.5', rx: '2', key: 'bottom-right' }],
])

export const SidebarPanelIcon = createLucideIcon('etlo-sidebar-panel', [
  ['path', { d: 'M6.5 4.25h3v15.5h-3a3 3 0 0 1-3-3v-9.5a3 3 0 0 1 3-3Z', ...ACCENT_FILL, key: 'pane' }],
  ['rect', { x: '3.5', y: '4.25', width: '17', height: '15.5', rx: '3', key: 'frame' }],
  ['path', { d: 'M9.5 4.25v15.5', key: 'divider' }],
])

export const AgentPanelIcon = createLucideIcon('etlo-agent-panel', [
  ['path', { d: 'M14.5 4.25h3a3 3 0 0 1 3 3v9.5a3 3 0 0 1-3 3h-3Z', ...ACCENT_FILL, key: 'pane' }],
  ['rect', { x: '3.5', y: '4.25', width: '17', height: '15.5', rx: '3', key: 'frame' }],
  ['path', { d: 'M14.5 4.25v15.5', key: 'divider' }],
])

export const CalendarIcon = createLucideIcon('etlo-calendar', [
  ['path', { d: 'M3.5 9.75V8a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v1.75Z', ...ACCENT_FILL, key: 'header' }],
  ['rect', { x: '3.5', y: '5', width: '17', height: '15', rx: '3', key: 'frame' }],
  ['path', { d: 'M8 3.25v3', key: 'left-pin' }],
  ['path', { d: 'M16 3.25v3', key: 'right-pin' }],
  ['path', { d: 'M3.5 9.75h17', key: 'rule' }],
  ['rect', { x: '13', y: '13', width: '3.5', height: '3.25', rx: '1', ...SOLID_FILL, key: 'day' }],
])

export const CalendarRangeIcon = createLucideIcon('etlo-calendar-range', [
  ['path', { d: 'M3.5 9.75V8a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3v1.75Z', ...ACCENT_FILL, key: 'header' }],
  ['rect', { x: '3.5', y: '5', width: '17', height: '15', rx: '3', key: 'frame' }],
  ['path', { d: 'M8 3.25v3', key: 'left-pin' }],
  ['path', { d: 'M16 3.25v3', key: 'right-pin' }],
  ['path', { d: 'M3.5 9.75h17', key: 'rule' }],
  ['rect', { x: '7.5', y: '13.5', width: '9', height: '2.75', rx: '1.35', ...SOLID_FILL, key: 'range' }],
])

export const AppearanceIcon = createLucideIcon('etlo-appearance', [
  ['path', { d: 'M12 4a8 8 0 0 1 0 16Z', ...ACCENT_FILL, key: 'half' }],
  ['circle', { cx: '12', cy: '12', r: '8', key: 'ring' }],
  ['path', { d: 'M12 4v16', key: 'axis' }],
])

export const SplitDiffIcon = createLucideIcon('etlo-split-diff', [
  ['path', { d: 'M6.5 4.25H12v15.5H6.5a3 3 0 0 1-3-3v-9.5a3 3 0 0 1 3-3Z', ...ACCENT_FILL, key: 'left' }],
  ['rect', { x: '3.5', y: '4.25', width: '17', height: '15.5', rx: '3', key: 'frame' }],
  ['path', { d: 'M12 4.25v15.5', key: 'divider' }],
])

export const UnifiedDiffIcon = createLucideIcon('etlo-unified-diff', [
  ['path', { d: 'M3.5 12V7.25a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3V12Z', ...ACCENT_FILL, key: 'top' }],
  ['rect', { x: '3.5', y: '4.25', width: '17', height: '15.5', rx: '3', key: 'frame' }],
  ['path', { d: 'M3.5 12h17', key: 'divider' }],
])

export const ChatContextIcon = createLucideIcon('etlo-chat-context', [
  ['path', { d: 'M3.5 9V7.25a3 3 0 0 1 3-3h11a3 3 0 0 1 3 3V9Z', ...ACCENT_FILL, key: 'header' }],
  ['rect', { x: '3.5', y: '4.25', width: '17', height: '15.5', rx: '3', key: 'frame' }],
  ['path', { d: 'M3.5 9h17', key: 'rule' }],
  ['path', { d: 'M7.5 12.75h9', key: 'line-1' }],
  ['path', { d: 'M7.5 16h5.5', key: 'line-2' }],
])

export const SettingsIcon = createLucideIcon('etlo-settings', [
  ['path', { d: 'M4 8h4', key: 'top-left' }],
  ['path', { d: 'M13 8h7', key: 'top-right' }],
  ['circle', { cx: '10.5', cy: '8', r: '2.5', ...ACCENT, key: 'top-knob' }],
  ['path', { d: 'M4 16h7', key: 'bottom-left' }],
  ['path', { d: 'M16 16h4', key: 'bottom-right' }],
  ['circle', { cx: '13.5', cy: '16', r: '2.5', ...ACCENT, key: 'bottom-knob' }],
])

export const KeyIcon = createLucideIcon('etlo-key', [
  ['circle', { cx: '8', cy: '15.5', r: '4.75', ...ACCENT, key: 'bow' }],
  ['circle', { cx: '8', cy: '15.5', r: '1.25', ...SOLID_FILL, key: 'hole' }],
  ['path', { d: 'M11.35 12.15 18.25 5.25l2.5 2.5', key: 'shaft' }],
  ['path', { d: 'm15.25 8.25 2.25 2.25', key: 'tooth' }],
])

export const FormattingIcon = createLucideIcon('etlo-formatting', [
  ['path', { d: 'M8.85 8.5h7l-.7 7h-7Z', ...ACCENT_FILL, key: 'cell' }],
  ['path', { d: 'M9.35 3.5 7.65 20.5', key: 'left-slant' }],
  ['path', { d: 'M16.35 3.5 14.65 20.5', key: 'right-slant' }],
  ['path', { d: 'M3.5 8.5h17', key: 'top-bar' }],
  ['path', { d: 'M3.5 15.5h17', key: 'bottom-bar' }],
])

export const CopyIcon = createLucideIcon('etlo-copy', [
  ['rect', { x: '9', y: '9', width: '11.5', height: '11.5', rx: '2.25', ...ACCENT, key: 'front' }],
  ['path', { d: 'M5.5 15a2 2 0 0 1-2-2V5.75A2.25 2.25 0 0 1 5.75 3.5H13a2 2 0 0 1 2 2', key: 'back' }],
])

export const ExpandIcon = createLucideIcon('etlo-expand', [
  ['path', { d: 'M14.5 4.25h5.25V9.5', key: 'top-right-head' }],
  ['path', { d: 'm19.75 4.25-6 6', key: 'top-right-shaft' }],
  ['path', { d: 'M9.5 19.75H4.25V14.5', key: 'bottom-left-head' }],
  ['path', { d: 'm4.25 19.75 6-6', key: 'bottom-left-shaft' }],
])

export const ImageIcon = createLucideIcon('etlo-image', [
  [
    'path',
    {
      d: 'M3 16.75 6.75 13a1.5 1.5 0 0 1 2.12 0l1.63 1.63 4.13-4.13a1.5 1.5 0 0 1 2.12 0L21 14.75V17a3 3 0 0 1-3 3H6a3 3 0 0 1-3-3Z',
      ...ACCENT_FILL,
      key: 'hills-fill',
    },
  ],
  ['rect', { x: '3', y: '4', width: '18', height: '16', rx: '3', key: 'frame' }],
  ['circle', { cx: '8.25', cy: '8.75', r: '1.35', ...SOLID_FILL, key: 'sun' }],
  [
    'path',
    {
      d: 'm3.25 16.5 3.5-3.5a1.5 1.5 0 0 1 2.12 0l1.63 1.63 4.13-4.13a1.5 1.5 0 0 1 2.12 0l4 4',
      key: 'hills',
    },
  ],
])

export const DownloadIcon = createLucideIcon('etlo-download', [
  ['path', { d: 'M12 4.25v9.75', key: 'stem' }],
  ['path', { d: 'm8.25 10.5 3.75 3.75 3.75-3.75', key: 'head' }],
  ['path', { d: 'M4 15v2.25a2.5 2.5 0 0 0 2.5 2.5h11a2.5 2.5 0 0 0 2.5-2.5V15', key: 'tray' }],
])
