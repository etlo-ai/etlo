import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { act, type ReactNode } from 'react'
import type { DashboardFilter, FilterValue } from '~/lib/engine'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ConditionFilter } = await import('~/features/dashboard/filters/condition-filter')
const { conditionDraftFromValue, evaluateConditionDraft } =
  await import('~/features/dashboard/filters/condition-filter-store')
const { FilterBar } = await import('~/features/dashboard/filters/dashboard-filters')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})

afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function mount(node: ReactNode) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  const rerender = (next: ReactNode) => {
    act(() => {
      root.render(next)
    })
  }
  rerender(node)
  const unmount = () => {
    act(() => {
      root.unmount()
    })
    container.remove()
  }
  cleanups.push(unmount)
  return { container, rerender }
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

function submitForm(form: HTMLFormElement | null | undefined) {
  if (!form) throw new Error('Expected form element')
  act(() => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  })
}

function findButton(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((el) => el.textContent?.trim() === label) as
    | HTMLButtonElement
    | undefined
}

function pickOperator(label: string) {
  const trigger = document.body.querySelector('[aria-label="Operator"]')
  click(trigger)
  const item = [...document.body.querySelectorAll('[role="option"]')].find(
    (el) => el.textContent?.trim() === label,
  )
  click(item)
}

const DEAL_FILTER: DashboardFilter = {
  id: 'deal',
  label: 'Deal',
  type: 'text',
  defaultOperator: 'contains',
}

const AMOUNT_FILTER: DashboardFilter = {
  id: 'amount',
  label: 'Amount',
  type: 'number',
  defaultOperator: 'gte',
}

describe('condition-filter-store logic', () => {
  test('decodes drafts with defaultOperator fallback and validates text, number, and between bounds', () => {
    expect(conditionDraftFromValue(DEAL_FILTER, null)).toEqual({
      op: 'contains',
      text: '',
      min: '',
      max: '',
    })
    expect(conditionDraftFromValue(DEAL_FILTER, 'acme')).toEqual({
      op: 'is',
      text: 'acme',
      min: '',
      max: '',
    })
    expect(conditionDraftFromValue(AMOUNT_FILTER, { op: 'between', min: 100, max: 500 })).toEqual({
      op: 'between',
      text: '',
      min: '100',
      max: '500',
    })

    expect(evaluateConditionDraft('text', { op: 'is', text: 'acme', min: '', max: '' })).toEqual({
      ok: true,
      value: 'acme',
    })
    expect(evaluateConditionDraft('text', { op: 'contains', text: 'acme', min: '', max: '' })).toEqual({
      ok: true,
      value: { op: 'contains', value: 'acme' },
    })
    expect(evaluateConditionDraft('text', { op: 'contains', text: '   ', min: '', max: '' })).toEqual({
      ok: true,
      value: null,
    })
    expect(evaluateConditionDraft('number', { op: 'eq', text: '5000', min: '', max: '' })).toEqual({
      ok: true,
      value: 5000,
    })
    expect(evaluateConditionDraft('number', { op: 'gte', text: '5000', min: '', max: '' })).toEqual({
      ok: true,
      value: { op: 'gte', value: 5000 },
    })
    expect(evaluateConditionDraft('number', { op: 'between', text: '', min: '100', max: '500' })).toEqual({
      ok: true,
      value: { op: 'between', min: 100, max: 500 },
    })
    expect(evaluateConditionDraft('number', { op: 'between', text: '', min: '100', max: '' })).toEqual({
      ok: true,
      value: { op: 'between', min: 100, max: null },
    })
    expect(evaluateConditionDraft('number', { op: 'between', text: '', min: '', max: '' })).toEqual({
      ok: true,
      value: null,
    })
    expect(evaluateConditionDraft('number', { op: 'between', text: '', min: '500', max: '100' }).ok).toBe(
      false,
    )
  })
})

describe('ConditionFilter popover UI', () => {
  test('text filter preselects defaultOperator, applies on submit, applies unary immediately, and clears to default', () => {
    const emitted: FilterValue[] = []
    let current: FilterValue = null
    let cleared = 0
    const build = () => (
      <ConditionFilter
        filter={DEAL_FILTER}
        value={current}
        onChange={(next) => {
          current = next
          emitted.push(next)
        }}
        onClear={
          current !== null
            ? () => {
                cleared += 1
                current = null
              }
            : undefined
        }
      />
    )
    const { container, rerender } = mount(build())

    expect(container.textContent).toContain('Deal')
    expect(container.textContent).toContain('Any')

    click(container.querySelector('button'))
    expect(document.body.querySelector('[aria-label="Operator"]')?.textContent).toContain('Contains')

    const input = document.body.querySelector('input[aria-label="Deal"]') as HTMLInputElement
    setInputValue(input, 'acme')
    submitForm(input.closest('form'))
    rerender(build())

    expect(emitted).toEqual([{ op: 'contains', value: 'acme' }])
    expect(container.textContent).toContain('contains acme')

    click(container.querySelector('button'))
    pickOperator('Is empty')
    rerender(build())

    expect(emitted.at(-1)).toEqual({ op: 'is_empty' })
    expect(container.textContent).toContain('is empty')

    click(container.querySelector('button'))
    click(findButton('Clear'))
    rerender(build())

    expect(cleared).toBe(1)
    expect(container.textContent).toContain('Any')
  })

  test('number filter supports between Min/Max, blocks inverted range, and applies unary is_not_empty immediately', () => {
    const emitted: FilterValue[] = []
    let current: FilterValue = null
    const build = () => (
      <ConditionFilter
        filter={AMOUNT_FILTER}
        value={current}
        onChange={(next) => {
          current = next
          emitted.push(next)
        }}
      />
    )
    const { container, rerender } = mount(build())

    click(container.querySelector('button'))
    expect(document.body.querySelector('[aria-label="Operator"]')?.textContent).toContain('At least')

    pickOperator('Between')
    const minInput = document.body.querySelector('input[aria-label="Minimum"]') as HTMLInputElement
    const maxInput = document.body.querySelector('input[aria-label="Maximum"]') as HTMLInputElement
    expect(minInput !== null).toBe(true)
    expect(maxInput !== null).toBe(true)

    setInputValue(minInput, '500')
    setInputValue(maxInput, '100')
    expect(findButton('Apply')?.disabled).toBe(true)
    expect(document.body.textContent).toContain('Minimum cannot exceed maximum')

    setInputValue(minInput, '100')
    setInputValue(maxInput, '500')
    expect(findButton('Apply')?.disabled).toBe(false)
    submitForm(minInput.closest('form'))
    rerender(build())

    expect(emitted).toEqual([{ op: 'between', min: 100, max: 500 }])
    expect(container.textContent).toContain('100 – 500')

    click(container.querySelector('button'))
    pickOperator('Is not empty')
    rerender(build())

    expect(emitted.at(-1)).toEqual({ op: 'is_not_empty' })
    expect(container.textContent).toContain('is not empty')
  })

  test('FilterBar uses popover FilterChip when condition-capable and inline InputFilter for bare {{id}}', () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const { container } = mount(
      <QueryClientProvider client={queryClient}>
        <FilterBar
          dashboardId="sales"
          filters={[
            { id: 'deal', label: 'Deal', type: 'text' },
            { id: 'bare_deal', label: 'Bare Deal', type: 'text' },
            { id: 'amount', label: 'Amount', type: 'number' },
            { id: 'bare_amount', label: 'Bare Amount', type: 'number' },
          ]}
          state={{}}
          onChange={() => {}}
          problems={{}}
          filterCapabilities={{
            deal: { supportsConditions: true },
            bare_deal: { supportsConditions: false },
            amount: { supportsConditions: true },
            bare_amount: { supportsConditions: false },
          }}
        />
      </QueryClientProvider>,
    )

    const dealSlot = container.querySelector('[data-filter-control="deal"]')!
    const bareDealSlot = container.querySelector('[data-filter-control="bare_deal"]')!
    const amountSlot = container.querySelector('[data-filter-control="amount"]')!
    const bareAmountSlot = container.querySelector('[data-filter-control="bare_amount"]')!

    expect(dealSlot.querySelector('button[aria-haspopup="dialog"]') !== null).toBe(true)
    expect(dealSlot.querySelector('input') === null).toBe(true)
    expect(bareDealSlot.querySelector('input') !== null).toBe(true)
    expect(bareDealSlot.querySelector('button[aria-haspopup="dialog"]') === null).toBe(true)

    expect(amountSlot.querySelector('button[aria-haspopup="dialog"]') !== null).toBe(true)
    expect(amountSlot.querySelector('input') === null).toBe(true)
    expect(bareAmountSlot.querySelector('input') !== null).toBe(true)
    expect(bareAmountSlot.querySelector('button[aria-haspopup="dialog"]') === null).toBe(true)
  })

  test('opening after filter.defaultOperator changes uses the updated defaultOperator and renders sm-sized inputs', () => {
    let activeFilter: DashboardFilter = { ...DEAL_FILTER, defaultOperator: 'contains' }
    const build = () => <ConditionFilter filter={activeFilter} value={null} onChange={() => {}} />
    const { container, rerender } = mount(build())

    activeFilter = { ...DEAL_FILTER, defaultOperator: 'starts_with' }
    rerender(build())

    click(container.querySelector('button'))
    expect(document.body.querySelector('[aria-label="Operator"]')?.textContent).toContain('Starts with')
    const input = document.body.querySelector('input[aria-label="Deal"]') as HTMLInputElement | null
    expect(input?.getAttribute('data-size')).toBe('sm')
    click(container.querySelector('button'))
  })
})
