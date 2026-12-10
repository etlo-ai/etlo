import type { MouseEvent, ReactNode } from 'react'
import { FOCUS_RING } from '~/components/ui/focus'
import type { ChartPick } from '~/features/dashboard/drill/drill-actions'

type OnPick = ((pick: ChartPick) => void) | undefined

interface KpiPointProps {
  title: string
  onPick: OnPick
  comparisonPicked?: boolean
  children: ReactNode
}

function anchorOf(event: MouseEvent<HTMLElement>) {
  const byKeyboard = event.detail === 0
  if (!byKeyboard) return { x: event.clientX, y: event.clientY }
  const box = event.currentTarget.getBoundingClientRect()
  return { x: box.left, y: box.bottom }
}

const COLUMN = 'flex min-h-0 flex-col'
const AREA = `-m-1 w-[calc(100%+0.5rem)] rounded-md p-1 ${COLUMN}`
const FOCUS = `cursor-pointer ${FOCUS_RING}`

export function KpiPoint({ title, onPick, comparisonPicked = false, children }: KpiPointProps) {
  if (!onPick) return children
  const label = `${title}: what this number offers`
  const pick = (event: MouseEvent<HTMLElement>) => onPick({ anchor: anchorOf(event) })
  if (!comparisonPicked) {
    return (
      <button
        type="button"
        aria-label={label}
        className={`hover:bg-subtle ${FOCUS} ${AREA} text-left`}
        onClick={pick}
      >
        {children}
      </button>
    )
  }
  return (
    // HTML: a button can't hold another, so the number's button lies under what is drawn and the comparison value's above it.
    <div className={`hover:bg-subtle relative ${AREA}`}>
      <button
        type="button"
        aria-label={label}
        className={`absolute inset-0 rounded-md ${FOCUS}`}
        onClick={pick}
      />
      <div className={`pointer-events-none relative ${COLUMN}`}>{children}</div>
    </div>
  )
}

interface KpiComparisonPointProps {
  title: string
  onPick: OnPick
  children: ReactNode
}

export function KpiComparisonPoint({ title, onPick, children }: KpiComparisonPointProps) {
  if (!onPick) return children
  return (
    <button
      type="button"
      data-slot="kpi-comparison-point"
      aria-label={`${title}: what the comparison value offers`}
      className={`hover:bg-subtle pointer-events-auto -mx-1 max-w-full min-w-0 self-start rounded-sm px-1 text-left ${FOCUS}`}
      onClick={(event) => onPick({ comparison: true, anchor: anchorOf(event) })}
    >
      {children}
    </button>
  )
}
