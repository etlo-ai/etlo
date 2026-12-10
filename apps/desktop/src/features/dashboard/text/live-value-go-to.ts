import { scheduleAnimationFrame } from '~/lib/browser'
import type { LiveValueClick } from '~/features/dashboard/text/live-value'

type GoTo = Extract<LiveValueClick, { kind: 'go-to' }>['target']

export const BLOCK_ID_ATTRIBUTE = 'data-block-id'
export const FILTER_CONTROL_ATTRIBUTE = 'data-filter-control'
export const FILTER_OVERFLOW_TRIGGER_ATTRIBUTE = 'data-filter-overflow-trigger'
export const FILTER_OVERFLOW_IDS_ATTRIBUTE = 'data-filter-overflow-ids'

const HIGHLIGHT_MS = 1600
const HIGHLIGHT: Keyframe[] = [
  { outline: '2px solid var(--ring)', outlineOffset: '3px' },
  { outline: '2px solid var(--ring)', outlineOffset: '3px', offset: 0.6 },
  { outline: '2px solid transparent', outlineOffset: '3px' },
]

function escapeSelectorValue(value: string) {
  return typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
    ? CSS.escape(value)
    : value.replace(/["\\]/g, '\\$&')
}

function selectorOf(target: GoTo) {
  const attribute = target.kind === 'widget' ? BLOCK_ID_ATTRIBUTE : FILTER_CONTROL_ATTRIBUTE
  return `[${attribute}="${escapeSelectorValue(target.id)}"]`
}

function focusAndHighlight(element: HTMLElement, focusControl: boolean, page: Document) {
  const still = page.defaultView?.matchMedia('(prefers-reduced-motion: reduce)').matches ?? false
  element.scrollIntoView({ behavior: still ? 'instant' : 'smooth', block: 'nearest' })
  if (focusControl) {
    element.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true })
  }
  element.getAnimations().forEach((animation) => animation.cancel())
  element.animate(HIGHLIGHT, { duration: HIGHLIGHT_MS, easing: 'ease-out' })
}

function findOverflowTrigger(filterId: string, page: Document): HTMLElement | null {
  const triggers = page.querySelectorAll<HTMLElement>(`[${FILTER_OVERFLOW_TRIGGER_ATTRIBUTE}]`)
  for (const trigger of triggers) {
    const raw = trigger.getAttribute(FILTER_OVERFLOW_IDS_ATTRIBUTE)
    if (!raw) continue
    try {
      const ids: unknown = JSON.parse(raw)
      if (Array.isArray(ids) && ids.includes(filterId)) return trigger
    } catch {
      continue
    }
  }
  return null
}

export function goToLiveValueSource(
  target: GoTo,
  page: Document,
  scheduleFrame: (callback: () => void) => () => void = scheduleAnimationFrame,
) {
  const element = page.querySelector<HTMLElement>(selectorOf(target))
  if (element) {
    focusAndHighlight(element, target.kind === 'filter', page)
    return
  }
  if (target.kind !== 'filter') return
  const trigger = findOverflowTrigger(target.id, page)
  if (!trigger) return
  trigger.click()
  scheduleFrame(() => {
    const revealed = page.querySelector<HTMLElement>(selectorOf(target))
    focusAndHighlight(revealed ?? trigger, revealed !== null, page)
  })
}
