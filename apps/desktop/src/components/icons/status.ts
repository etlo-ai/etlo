import { createLucideIcon } from 'lucide-react'
import { ACCENT_FILL, SOLID_FILL } from './shared'

export const InfoIcon = createLucideIcon('etlo-info', [
  ['circle', { cx: '12', cy: '12', r: '9', ...ACCENT_FILL, key: 'circle' }],
  ['path', { d: 'M10.85 11.25h1.15v4.5', key: 'stem' }],
  ['path', { d: 'M10.5 15.75h3', key: 'foot' }],
  ['circle', { cx: '12', cy: '7.75', r: '1.15', ...SOLID_FILL, key: 'dot' }],
])

export const SuccessIcon = createLucideIcon('etlo-success', [
  ['circle', { cx: '12', cy: '12', r: '9', ...ACCENT_FILL, key: 'circle' }],
  ['path', { d: 'm8.5 12.25 2.25 2.25 4.75-5', key: 'check' }],
])

export const WarningIcon = createLucideIcon('etlo-warning', [
  [
    'path',
    {
      d: 'M10.35 4.6a1.9 1.9 0 0 1 3.3 0l6.65 11.55a1.9 1.9 0 0 1-1.65 2.85H5.35a1.9 1.9 0 0 1-1.65-2.85Z',
      ...ACCENT_FILL,
      key: 'triangle',
    },
  ],
  ['path', { d: 'M12 9.5v3.75', key: 'stem' }],
  ['circle', { cx: '12', cy: '16', r: '1.1', ...SOLID_FILL, key: 'dot' }],
])

export const ErrorIcon = createLucideIcon('etlo-error', [
  ['circle', { cx: '12', cy: '12', r: '9', ...ACCENT_FILL, key: 'circle' }],
  ['path', { d: 'm9.25 9.25 5.5 5.5', key: 'slash-1' }],
  ['path', { d: 'm14.75 9.25-5.5 5.5', key: 'slash-2' }],
])

export const HelpIcon = createLucideIcon('etlo-help', [
  ['circle', { cx: '12', cy: '12', r: '9', ...ACCENT_FILL, key: 'circle' }],
  ['path', { d: 'M9.75 9.5a2.35 2.35 0 0 1 4.5.95c0 1.45-2.25 1.8-2.25 3.05', key: 'question' }],
  ['circle', { cx: '12', cy: '16.5', r: '1.1', ...SOLID_FILL, key: 'dot' }],
])
