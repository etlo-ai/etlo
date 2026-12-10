import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act, type ReactNode } from 'react'
import type { WidgetDef } from '~/lib/engine'

const HAPPY_DOM_OPTIONS = {
  settings: {
    navigation: {
      disableMainFrameNavigation: true,
      disableChildPageNavigation: true,
    },
  },
}

GlobalRegistrator.register(HAPPY_DOM_OPTIONS)
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
if (typeof document.getAnimations !== 'function') {
  document.getAnimations = () => []
}
const { createRoot } = await import('react-dom/client')
const { ColumnSettings } = await import('~/features/dashboard-editor/table/column-settings')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register(HAPPY_DOM_OPTIONS)
})

afterAll(async () => {
  await GlobalRegistrator.unregister()
})

const cleanups: (() => void)[] = []
afterEach(() => {
  for (let cleanup = cleanups.pop(); cleanup; cleanup = cleanups.pop()) cleanup()
})

function mount(node: ReactNode) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = (next: ReactNode) => {
    act(() => {
      root.render(next)
    })
  }
  render(node)
  const unmount = () => {
    act(() => {
      root.unmount()
    })
    container.remove()
  }
  cleanups.push(unmount)
  return { container, render, unmount }
}

function selectOption(container: HTMLElement, triggerLabel: string, optionLabel: string) {
  const trigger = container.querySelector<HTMLButtonElement>(`button[aria-label="${triggerLabel}"]`)
  if (!trigger) throw new Error(`Missing select trigger "${triggerLabel}"`)
  act(() => {
    trigger.click()
  })
  const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (item) => item.textContent?.trim() === optionLabel,
  )
  if (!option) throw new Error(`Missing option "${optionLabel}"`)
  act(() => {
    option.click()
  })
}

const baseWidget: WidgetDef = {
  id: 'accounts',
  title: 'Accounts',
  type: 'table',
  sql: 'select * from accounts',
}

test('shows Total selector only when widget.totals is enabled, defaults numeric to Sum and percent to None, and clears default back to undefined', () => {
  const patches: Partial<WidgetDef>[] = []
  const revenueColumn = { name: 'revenue', type: 'DOUBLE', kind: 'number' as const }
  const marginColumn = { name: 'margin', type: 'DOUBLE', kind: 'number' as const }
  const set = (patch: Partial<WidgetDef>) => patches.push(patch)

  const view = mount(<ColumnSettings widget={baseWidget} column={revenueColumn} error={null} set={set} />)
  expect(view.container.querySelector('button[aria-label="Total"]')).toBeNull()

  view.render(
    <ColumnSettings widget={{ ...baseWidget, totals: true }} column={revenueColumn} error={null} set={set} />,
  )
  const revenueTrigger = view.container.querySelector<HTMLButtonElement>('button[aria-label="Total"]')
  expect(revenueTrigger?.textContent).toContain('Sum')

  selectOption(view.container, 'Total', 'Average')
  expect(patches.at(-1)).toEqual({ columns: { revenue: { total: 'avg' } } })

  view.render(
    <ColumnSettings
      widget={{ ...baseWidget, totals: true, columns: { revenue: { total: 'avg' } } }}
      column={revenueColumn}
      error={null}
      set={set}
    />,
  )
  selectOption(view.container, 'Total', 'Sum')
  expect(patches.at(-1)).toEqual({ columns: undefined })

  view.render(
    <ColumnSettings
      widget={{ ...baseWidget, totals: true, columns: { margin: { format: 'percent' } } }}
      column={marginColumn}
      error={null}
      set={set}
    />,
  )
  const marginTrigger = view.container.querySelector<HTMLButtonElement>('button[aria-label="Total"]')
  expect(marginTrigger?.textContent).toContain('None')

  selectOption(view.container, 'Total', 'Average')
  expect(patches.at(-1)).toEqual({ columns: { margin: { format: 'percent', total: 'avg' } } })

  view.render(
    <ColumnSettings
      widget={{ ...baseWidget, totals: true, columns: { margin: { format: 'percent', total: 'avg' } } }}
      column={marginColumn}
      error={null}
      set={set}
    />,
  )
  selectOption(view.container, 'Total', 'None')
  expect(patches.at(-1)).toEqual({ columns: { margin: { format: 'percent' } } })
})

test('offers Sparkline display toggle for list columns and parseable string series, and omits it for plain text', () => {
  const patches: Partial<WidgetDef>[] = []
  const listColumn = { name: 'trend', type: 'INTEGER[]', kind: 'other' as const }
  const textColumn = { name: 'owner', type: 'VARCHAR', kind: 'string' as const }
  const csvColumn = { name: 'history', type: 'VARCHAR', kind: 'string' as const }
  const set = (patch: Partial<WidgetDef>) => patches.push(patch)

  const view = mount(
    <ColumnSettings
      widget={baseWidget}
      column={listColumn}
      rows={[{ trend: [1, 2, 3] }]}
      error={null}
      set={set}
    />,
  )
  const sparklineButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Sparkline',
  )
  expect(sparklineButton).toBeDefined()
  act(() => {
    sparklineButton!.click()
  })
  expect(patches.at(-1)).toEqual({ columns: { trend: { style: 'sparkline' } } })

  view.render(
    <ColumnSettings
      widget={{ ...baseWidget, columns: { history: { style: 'sparkline' } } }}
      column={csvColumn}
      rows={[{ history: '10, 20, 30' }]}
      error={null}
      set={set}
    />,
  )
  const textButton = [...view.container.querySelectorAll<HTMLButtonElement>('button')].find(
    (btn) => btn.textContent?.trim() === 'Text',
  )
  expect(textButton).toBeDefined()
  act(() => {
    textButton!.click()
  })
  expect(patches.at(-1)).toEqual({ columns: undefined })

  view.render(
    <ColumnSettings
      widget={baseWidget}
      column={textColumn}
      rows={[{ owner: 'Alice' }]}
      error={null}
      set={set}
    />,
  )
  expect(view.container.textContent).not.toContain('Sparkline')
})
