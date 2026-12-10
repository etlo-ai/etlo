import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { act } from 'react'
import type { DashboardEditor } from '~/features/dashboard-editor/draft/use-dashboard-editor'
import type { DashboardDef, DashboardFilter, FilterValue } from '~/lib/engine'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
if (typeof document.getAnimations !== 'function') {
  document.getAnimations = () => []
}
const { createRoot } = await import('react-dom/client')
const { FilterSettings } = await import('~/features/dashboard-editor/settings/filter-settings')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})

afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function mountFilterSettings(initialFilter: DashboardFilter) {
  let filter = initialFilter
  const patches: Partial<DashboardFilter>[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const render = () => {
    const definition: DashboardDef = { id: 'sales', title: 'Sales', filters: [filter], blocks: [] }
    const editor = {
      widgets: [],
      select: () => {},
      apply: () => {},
      updateFilter: (_id: string, patch: Partial<DashboardFilter>) => {
        patches.push(patch)
        filter = { ...filter, ...patch }
      },
    } as unknown as DashboardEditor
    act(() => {
      root.render(<FilterSettings editor={editor} definition={definition} filter={filter} />)
    })
  }
  render()
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return { container, patches, rerender: render, current: () => filter }
}

function click(element: Element | null | undefined) {
  if (!element) throw new Error('Expected element to click')
  act(() => {
    element.dispatchEvent(new MouseEvent('click', { bubbles: true }))
  })
}

function setInputValue(input: HTMLInputElement | null | undefined, value: string) {
  if (!input) throw new Error('Expected input element')
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value)
    input.dispatchEvent(new Event('input', { bubbles: true }))
  })
}

function findButton(container: Element, label: string): HTMLButtonElement | undefined {
  return [...container.querySelectorAll('button')].find((el) => el.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined
}

describe('FilterSettings structured defaults', () => {
  test.each<[string, DashboardFilter, string, string, FilterValue]>([
    [
      'text condition',
      { id: 'deal', label: 'Deal', type: 'text', default: { op: 'contains', value: 'acme' } },
      'contains acme',
      'beta',
      'beta',
    ],
    [
      'number between condition',
      { id: 'amount', label: 'Amount', type: 'number', default: { op: 'between', min: 100, max: 500 } },
      '100 – 500',
      '250',
      250,
    ],
    [
      'unary is_empty condition',
      { id: 'notes', label: 'Notes', type: 'text', default: { op: 'is_empty' } },
      'is empty',
      'hello',
      'hello',
    ],
    [
      'select exclude',
      {
        id: 'region',
        label: 'Region',
        type: 'select',
        options: ['EMEA', 'APAC'],
        default: { exclude: ['EMEA'] },
      },
      'not EMEA',
      'APAC',
      'APAC',
    ],
    [
      'select blank [null]',
      { id: 'region', label: 'Region', type: 'select', options: ['EMEA'], default: [null] },
      '(none)',
      'EMEA',
      'EMEA',
    ],
  ])(
    '%s shows a read-only summary with Clear instead of an editable prose input, then allows plain entry after clearing',
    (_name, initialFilter, expectedSummary, nextInput, expectedSaved) => {
      const { container, patches, rerender, current } = mountFilterSettings(initialFilter)

      expect(container.querySelector('#filter-default') === null).toBe(true)
      expect(container.textContent).toContain(expectedSummary)

      click(findButton(container, 'Clear'))
      expect(patches.at(-1)).toEqual({ default: undefined })
      expect(current().default).toBeUndefined()

      rerender()
      const input = container.querySelector('#filter-default') as HTMLInputElement | null
      expect(input !== null).toBe(true)
      expect(input?.value).toBe('')

      setInputValue(input, nextInput)
      expect(current().default).toEqual(expectedSaved)
    },
  )
})
