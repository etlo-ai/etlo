import { UTC } from '@etlo/calendar'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import type { Selection } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import type { ShownFilter } from '~/features/dashboard/filters/filter-reading'
import type { DashboardFilter, FilterValue } from '~/lib/engine'
import { createStore } from '~/lib/store'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { DateRangeFilter } = await import('~/features/dashboard/filters/date-range-filter')
const { ProjectTimezoneProvider } = await import('~/features/dashboard/filters/project-today')
const { editorFilterBar } = await import('~/features/dashboard-editor/canvas/editor-filter-bar')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
  if (actEnvironment) Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', actEnvironment)
  else Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

const PERIOD_FILTER: DashboardFilter = {
  id: 'period',
  label: 'Period',
  type: 'date_range',
  default: 'last_90_days',
}

test('DateRangeFilter keeps the same chip button DOM node when stepping from a preset to a fixed span', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  let currentValue: FilterValue = 'last_90_days'
  const render = () => {
    act(() => {
      root.render(
        <ProjectTimezoneProvider timezone={UTC}>
          <DateRangeFilter
            filter={PERIOD_FILTER}
            value={currentValue}
            onChange={(next) => {
              currentValue = next
            }}
          />
        </ProjectTimezoneProvider>,
      )
    })
  }

  render()

  const buttonsBefore = [...container.querySelectorAll('button')]
  const chipBefore = buttonsBefore.find((button) => button.textContent?.includes('Period'))
  const stepBack = buttonsBefore.find((button) => button.getAttribute('aria-label') === 'Previous period')
  expect(chipBefore).toBeDefined()
  expect(stepBack).toBeDefined()
  expect(chipBefore?.className).toContain('tabular-nums')

  await act(async () => {
    stepBack?.click()
    await Promise.resolve()
  })
  expect(typeof currentValue).toBe('string')
  expect(currentValue).not.toBe('last_90_days')

  render()

  const chipAfter = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Period'),
  )
  expect(chipAfter).toBe(chipBefore)
  expect(chipAfter?.className).toContain('tabular-nums')

  await act(async () => {
    chipAfter?.dispatchEvent(new MouseEvent('pointerenter', { bubbles: true }))
    chipAfter?.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }))
    chipAfter?.focus()
    await Promise.resolve()
  })
  const tips = [...document.querySelectorAll('[data-slot="tooltip-content"]')].map((tip) => tip.textContent)
  expect(tips.filter((text) => text !== 'Previous period' && text !== 'Next period')).toEqual([])
})

test('DateRangeFilter keeps the same Calendar root and day buttons mounted when picking a day', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  act(() => {
    root.render(
      <ProjectTimezoneProvider timezone={UTC}>
        <DateRangeFilter filter={PERIOD_FILTER} value="2026-01-01..2026-01-15" onChange={() => {}} />
      </ProjectTimezoneProvider>,
    )
  })

  const chip = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Period'),
  )
  expect(chip).toBeDefined()

  await act(async () => {
    chip?.click()
    await Promise.resolve()
  })

  const calendarBefore = document.querySelector('[data-slot="calendar"]')
  const dayButtonsBefore = [
    ...document.querySelectorAll<HTMLButtonElement>('[data-slot="calendar"] [data-slot="calendar-day"]'),
  ]
  const dayButtonBefore = dayButtonsBefore[5]
  expect(calendarBefore).not.toBeNull()
  expect(dayButtonBefore).toBeDefined()

  await act(async () => {
    dayButtonBefore?.click()
    await Promise.resolve()
  })

  const calendarAfter = document.querySelector('[data-slot="calendar"]')
  const dayButtonAfter = document.querySelectorAll<HTMLButtonElement>(
    '[data-slot="calendar"] [data-slot="calendar-day"]',
  )[5]
  expect(calendarAfter).toBe(calendarBefore)
  expect(dayButtonAfter).toBe(dayButtonBefore)
})

test('DateRangeFilter applies a single-clicked calendar date instead of reapplying the previous range', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  const applied: FilterValue[] = []
  act(() => {
    root.render(
      <ProjectTimezoneProvider timezone={UTC}>
        <DateRangeFilter
          filter={PERIOD_FILTER}
          value="2026-01-03..2026-01-10"
          onChange={(next) => {
            applied.push(next)
          }}
        />
      </ProjectTimezoneProvider>,
    )
  })

  const chip = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Period'),
  )
  await act(async () => {
    chip?.click()
    await Promise.resolve()
  })

  const jan12 = document.querySelector<HTMLElement>('[data-slot="calendar-day"][data-value="2026-01-12"]')
  expect(jan12).not.toBeNull()

  await act(async () => {
    jan12?.click()
    await Promise.resolve()
  })

  const applyButton = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Apply',
  )
  expect(applyButton).toBeDefined()

  await act(async () => {
    applyButton?.click()
    await Promise.resolve()
  })

  expect(applied).toEqual(['2026-01-12..2026-01-12'])
})

test('DateRangeFilter restores an unapplied completed range when Escape cancels a new anchor', async () => {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  const applied: FilterValue[] = []
  act(() => {
    root.render(
      <ProjectTimezoneProvider timezone={UTC}>
        <DateRangeFilter
          filter={PERIOD_FILTER}
          value="2026-01-03..2026-01-10"
          onChange={(next) => {
            applied.push(next)
          }}
        />
      </ProjectTimezoneProvider>,
    )
  })

  const chip = [...container.querySelectorAll('button')].find((button) =>
    button.textContent?.includes('Period'),
  )
  await act(async () => {
    chip?.click()
    await Promise.resolve()
  })

  const day = (iso: string) =>
    document.querySelector<HTMLElement>(`[data-slot="calendar-day"][data-value="${iso}"]`)

  await act(async () => {
    day('2026-01-12')?.click()
    await Promise.resolve()
  })
  await act(async () => {
    day('2026-01-20')?.click()
    await Promise.resolve()
  })
  await act(async () => {
    day('2026-01-23')?.click()
    await Promise.resolve()
  })
  await act(async () => {
    day('2026-01-23')?.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    )
    await Promise.resolve()
  })

  const applyButton = [...document.querySelectorAll('button')].find(
    (button) => button.textContent?.trim() === 'Apply',
  )
  await act(async () => {
    applyButton?.click()
    await Promise.resolve()
  })

  expect(applied).toEqual(['2026-01-12..2026-01-20'])
})

test('editorFilterBar keeps the same filter chip button DOM node when selecting an agent-changed chip or toggling steppability', () => {
  const editorPeriod: DashboardFilter = { ...PERIOD_FILTER, default: 'all_time' }
  const makeShown = (value: FilterValue): ShownFilter => ({
    filter: editorPeriod,
    value,
    labels: undefined,
    resolvedGrain: null,
    problem: null,
  })
  const makeEditor = (selected: boolean, agentChanged: boolean): DashboardEditor => {
    const selection: Selection = selected ? { kind: 'filter', id: editorPeriod.id } : { kind: 'dashboard' }
    return {
      selectionStore: createStore(selection, () => ({})),
      agentChange: agentChanged ? { filters: [editorPeriod.id], blocks: [], dashboard: false } : null,
      select: () => {},
      prefillAgent: () => {},
    } as unknown as DashboardEditor
  }

  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })

  function renderChip(selected: boolean, agentChanged: boolean, value: FilterValue) {
    const bar = editorFilterBar(makeEditor(selected, agentChanged))
    act(() => {
      root.render(
        <ProjectTimezoneProvider timezone={UTC}>{bar.chip(makeShown(value))}</ProjectTimezoneProvider>,
      )
    })
  }

  renderChip(false, true, 'all_time')
  const chipButton = () =>
    [...container.querySelectorAll('button')].find((button) => button.textContent?.includes('Period'))
  const before = chipButton()
  expect(before).toBeDefined()
  expect(container.querySelector('[data-editor-frame="agent"]')).not.toBeNull()

  renderChip(true, true, 'all_time')
  expect(chipButton()).toBe(before)
  expect(container.querySelector('[data-editor-frame="agent"]')).toBeNull()

  renderChip(true, true, 'last_30_days')
  expect(chipButton()).toBe(before)
  expect(container.querySelectorAll('button').length).toBe(3)
})
