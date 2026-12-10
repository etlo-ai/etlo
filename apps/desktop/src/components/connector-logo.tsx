import type { Ref } from 'react'
import { cn } from '~/lib/cn'
import { iconSrc } from '~/lib/connector-display'

const CHART_COLORS = [
  'var(--chart-1)',
  'var(--chart-2)',
  'var(--chart-3)',
  'var(--chart-4)',
  'var(--chart-5)',
] as const

const ANGLES = [0, 90, 45, -45] as const

const WEBSITE_TEAL = '#217E96'

const WEBSITE_ICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100">
<defs><clipPath id="earth"><circle cx="50" cy="50" r="30.5"/></clipPath></defs>
<rect width="100" height="100" fill="${WEBSITE_TEAL}"/>
<g clip-path="url(#earth)" fill="#fff">
<path d="M16 32C26 32 36 34.5 40 40.5C43 45.5 39 51.5 33 53.5C28 55.5 29 60.5 34 64.5C38 68.5 36 77 28 82H16Z"/>
<path d="M59 18H84V56C76 57.5 68 55.5 64 50.5C60 45.5 62 40.5 58 36.5C53 32.5 52 24 59 18Z"/>
<circle cx="71" cy="71" r="10"/>
</g>
<circle cx="50" cy="50" r="30.5" fill="none" stroke="#fff" stroke-width="5.5"/>
</svg>`

export const WEBSITE_ICON_SRC = iconSrc(WEBSITE_ICON)

const CORNER_SHARE = 0.22

export function logoCorner(size: number) {
  return Math.round(size * CORNER_SHARE)
}

function strataFor(id: string) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  const next = () => {
    h = (h + 0x6d2b79f5) | 0
    let t = Math.imul(h ^ (h >>> 15), 1 | h)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const color = CHART_COLORS[Math.floor(next() * CHART_COLORS.length)] ?? CHART_COLORS[0]
  const angle = ANGLES[Math.floor(next() * ANGLES.length)] ?? ANGLES[0]
  const lightEnd = 30 + Math.floor(next() * 14)
  const darkStart = 62 + Math.floor(next() * 14)
  return { color, angle, lightEnd, darkStart }
}

function StrataLogo({ id }: { id: string }) {
  const { color, angle, lightEnd, darkStart } = strataFor(id)
  return (
    <svg viewBox="0 0 100 100" className="size-full">
      <rect width="100" height="100" fill={color} />
      <g transform={`rotate(${angle} 50 50)`}>
        <rect x="-25" y="-25" width="150" height={lightEnd + 25} fill="#fff" fillOpacity="0.3" />
        <rect x="-25" y={darkStart} width="150" height={125 - darkStart} fill="#000" fillOpacity="0.24" />
      </g>
    </svg>
  )
}

export function ConnectorLogo({
  id,
  src,
  size = 32,
  className,
  ref,
}: {
  id: string
  src?: string
  size?: number
  className?: string
  ref?: Ref<HTMLSpanElement>
}) {
  return (
    <span
      ref={ref}
      className={cn(
        'relative flex shrink-0 overflow-hidden after:pointer-events-none after:absolute after:inset-0 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-black/8 dark:after:ring-white/12 [&>svg]:size-full!',
        className,
      )}
      style={{ width: size, height: size, borderRadius: logoCorner(size) }}
      aria-hidden
    >
      {src ? <img src={src} alt="" className="size-full object-contain" /> : <StrataLogo id={id} />}
    </span>
  )
}
