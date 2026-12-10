import type { SVGProps } from 'react'
import { ACCENT_FILL } from './shared'

type IconProps = SVGProps<SVGSVGElement>

const BASE = {
  xmlns: 'http://www.w3.org/2000/svg',
  viewBox: '0 0 24 24',
  fill: 'none',
  stroke: 'currentColor',
  strokeWidth: 2,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  'aria-hidden': true,
} as const

export function NewChatIcon({ tone, ...props }: IconProps & { tone?: 'agent' }) {
  const agent = tone === 'agent'
  return (
    <svg {...BASE} {...props}>
      <path
        d="M7 3.5h10a4.5 4.5 0 0 1 4.5 4.5v5a4.5 4.5 0 0 1-4.5 4.5h-6L7 21v-3.5A4.5 4.5 0 0 1 2.5 13V8A4.5 4.5 0 0 1 7 3.5Z"
        className={agent ? 'fill-info stroke-info' : undefined}
      />
      <ellipse
        cx="12"
        cy="10.5"
        rx="4.6"
        ry="3.4"
        {...(agent ? { fill: '#fff', stroke: 'none' } : ACCENT_FILL)}
      />
      <circle cx="13.2" cy="9.8" r="1.85" fill={agent ? '#160f3d' : 'currentColor'} stroke="none" />
      {agent && <circle cx="13.9" cy="9.1" r="0.65" fill="#fff" stroke="none" />}
    </svg>
  )
}
