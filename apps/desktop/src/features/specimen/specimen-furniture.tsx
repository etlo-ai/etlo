import type { ReactNode } from 'react'
import { XIcon } from 'lucide-react'
import type { DecisionNumber } from '~/features/specimen/design-decisions'
import { SidebarPane } from '~/components/ui/sidebar-pane'
import { cn } from '~/lib/cn'

export interface LegendEntry {
  readonly what: string
  readonly decision: DecisionNumber
}

export function Marker({ n, className }: { n: number; className?: string }) {
  return (
    <span
      data-specimen="marker"
      className={cn(
        'bg-invert text-invert-foreground flex size-4 shrink-0 items-center justify-center rounded-full text-2xs leading-none font-medium tabular-nums select-none',
        className,
      )}
    >
      {n}
    </span>
  )
}

type MarkerSpot = 'gutter' | 'toolbar' | 'heading' | 'right' | 'inset' | 'edge' | 'corner'

const MARKER_SPOT: Record<MarkerSpot, string> = {
  gutter: 'top-0.5 right-full me-1',
  toolbar: 'top-1.5 right-full me-1',
  heading: 'top-0.5 left-1',
  right: 'top-3.5 left-full ms-1',
  inset: 'top-1/2 left-1 -translate-y-1/2',
  edge: 'top-0 left-1 -translate-y-1/2',
  corner: '-top-2 -right-2',
}

interface MarkedProps {
  n: number
  spot?: MarkerSpot
  className?: string
  children: ReactNode
}

export function Marked({ n, spot = 'gutter', className, children }: MarkedProps) {
  return (
    <div className={cn('relative', className)}>
      {children}
      <Marker n={n} className={cn('absolute z-(--z-sticky)', MARKER_SPOT[spot])} />
    </div>
  )
}

type MeasureOf = 'gap-x' | 'gap-y' | 'height'

const MEASURE_PLACE: Record<MeasureOf, string> = {
  'gap-x': 'top-full right-full mt-0.5 flex-col items-center',
  'gap-y': 'bottom-full left-full ms-1 items-center gap-1',
  height: 'inset-y-0 left-full ms-1 items-center gap-1',
}

const MEASURE_BAR: Record<MeasureOf, string> = {
  'gap-x': 'h-1 w-full border-x border-b',
  'gap-y': 'h-full w-1 border-y border-r',
  height: 'h-full w-1 border-y border-r',
}

function edgeBefore(anchor: HTMLElement, axis: 'x' | 'y'): number {
  const before = anchor.previousElementSibling
  if (before) {
    const box = before.getBoundingClientRect()
    return axis === 'x' ? box.right : box.bottom
  }
  const within = anchor.parentElement
  if (!within) return 0
  const box = within.getBoundingClientRect()
  return axis === 'x' ? box.left + within.clientLeft : box.top + within.clientTop
}

function measuredPx(of: MeasureOf, anchor: HTMLElement): number {
  const box = anchor.getBoundingClientRect()
  if (of === 'height') return Math.round(box.height)
  if (of === 'gap-x') return Math.round(box.left - edgeBefore(anchor, 'x'))
  return Math.round(box.top - edgeBefore(anchor, 'y'))
}

function attachMeasure(node: HTMLElement | null) {
  const anchor = node?.parentElement
  const label = node?.lastElementChild
  if (!node || !anchor || !label) return
  const of = node.dataset.of as MeasureOf
  const px = measuredPx(of, anchor)
  if (of === 'gap-x') node.style.width = `${px}px`
  if (of === 'gap-y') node.style.height = `${px}px`
  label.textContent = String(px)
}

export function Measure({ of }: { of: MeasureOf }) {
  return (
    <span
      ref={attachMeasure}
      aria-hidden
      data-specimen="measure"
      data-of={of}
      className={cn(
        'text-muted-foreground pointer-events-none absolute flex text-2xs tabular-nums select-none',
        MEASURE_PLACE[of],
      )}
    >
      <span className={cn('border-muted-foreground shrink-0', MEASURE_BAR[of])} />
      <span className="whitespace-nowrap" />
    </span>
  )
}

interface ExampleProps {
  label: ReactNode
  wrong?: boolean
  fill?: boolean
  className?: string
  children: ReactNode
}

export function Example({ label, wrong = false, fill = false, className, children }: ExampleProps) {
  return (
    <figure data-specimen="example" className={cn('flex min-w-0 flex-col gap-2', className)}>
      <figcaption className="text-muted-foreground flex min-w-0 items-center gap-1 text-2xs">
        {wrong && <XIcon className="text-destructive-foreground size-3 shrink-0" />}
        <span className="truncate">
          {wrong && 'Not this: '}
          {label}
        </span>
      </figcaption>
      <div inert={wrong} className={cn('min-w-0', fill && 'flex flex-1 flex-col', wrong && 'opacity-50')}>
        {children}
      </div>
    </figure>
  )
}

export function PageFrame({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <div
      data-specimen="page-frame"
      className={cn('bg-sidebar border-border flex min-w-0 rounded-xl border ps-6 pt-1.5', className)}
    >
      <SidebarPane className="relative">{children}</SidebarPane>
    </div>
  )
}
