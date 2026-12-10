import { createLucideIcon } from 'lucide-react'

export const AgentIcon = createLucideIcon('agent', [
  [
    'path',
    {
      d: 'M4.8 20.5C2.72 20.5 2.03 18.42 3.24 16.68C4.11 15.3 3.76 13.21 4.45 10.79C5.49 6.28 8.62 3.5 12.09 3.5C16.25 3.5 19.03 6.62 19.55 10.79C19.89 13.21 19.89 14.95 20.93 16.68C21.97 18.59 21.11 20.5 19.03 20.5Z',
      className: 'fill-info stroke-info',
      strokeWidth: 1,
      key: 'body',
    },
  ],
  ['ellipse', { cx: '12.1', cy: '11.6', rx: '4.7', ry: '3.5', fill: '#fff', stroke: 'none', key: 'eye' }],
  ['circle', { cx: '12.6', cy: '11.8', r: '2.1', fill: '#160f3d', stroke: 'none', key: 'pupil' }],
  ['circle', { cx: '13.4', cy: '11', r: '0.75', fill: '#fff', stroke: 'none', key: 'glint' }],
])
