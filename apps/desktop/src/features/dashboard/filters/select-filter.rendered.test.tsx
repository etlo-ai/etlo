import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import { act, type ReactNode } from 'react'
import { client, type DashboardFilter, type FilterOptions, type FilterValue } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { FilterBar } = await import('~/features/dashboard/filters/dashboard-filters')
const { SelectFilter } = await import('~/features/dashboard/filters/select-filter')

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

const MULTI_REGION: DashboardFilter = {
  id: 'region',
  label: 'Region',
  type: 'select',
  multiple: true,
  options: 'select distinct region from deals',
}

const SINGLE_REGION: DashboardFilter = {
  id: 'region',
  label: 'Region',
  type: 'select',
  multiple: false,
  options: 'select distinct region from deals',
}

const OPTIONS: FilterOptions[string] = {
  options: [
    { value: 'EMEA', label: 'EMEA' },
    { value: 'Test', label: 'Test' },
    { value: 'null', label: 'null' },
    { value: null, label: '(none)' },
  ],
  error: null,
}

function openSelectPopover(container: HTMLElement) {
  const trigger = container.querySelector('button')
  click(trigger)
}

function findTab(label: string) {
  return [...document.body.querySelectorAll('[role="tab"]')].find((el) => el.textContent?.trim() === label)
}

function findOption(label: string) {
  return [...document.body.querySelectorAll('[role="option"]')].find((el) => {
    const spans = [...el.querySelectorAll('span')]
    return spans.some((span) => span.textContent === label)
  })
}

describe('SelectFilter Include/Exclude and (none)', () => {
  test('hides Include/Exclude control and (none) option when filter is not condition-capable', () => {
    const { container } = mount(
      <SelectFilter
        filter={MULTI_REGION}
        value={null}
        options={OPTIONS}
        loading={false}
        supportsConditions={false}
        onChange={() => {}}
      />,
    )
    openSelectPopover(container)

    expect(findTab('Include') === undefined).toBe(true)
    expect(findTab('Exclude') === undefined).toBe(true)
    expect(findOption('(none)') === undefined).toBe(true)
    expect(findOption('EMEA') !== undefined).toBe(true)
    expect(findOption('null') !== undefined).toBe(true)
  })

  test('supports Include/Exclude switching, Only in Exclude mode, and chip summaries when condition-capable', () => {
    const emitted: FilterValue[] = []
    let current: FilterValue = null
    const renderCurrent = (rerender?: (node: ReactNode) => void) => {
      const node = (
        <SelectFilter
          filter={MULTI_REGION}
          value={current}
          options={OPTIONS}
          loading={false}
          supportsConditions
          onChange={(next) => {
            emitted.push(next)
            current = next
            rerender?.(
              <SelectFilter
                filter={MULTI_REGION}
                value={current}
                options={OPTIONS}
                loading={false}
                supportsConditions
                onChange={(v) => {
                  emitted.push(v)
                  current = v
                }}
              />,
            )
          }}
        />
      )
      return node
    }

    const { container, rerender } = mount(renderCurrent())
    rerender(renderCurrent(rerender))
    openSelectPopover(container)

    expect(findTab('Include') !== undefined).toBe(true)
    expect(findTab('Exclude') !== undefined).toBe(true)
    expect(findOption('(none)') !== undefined).toBe(true)

    click(findTab('Exclude'))
    click(findOption('Test'))
    expect(emitted.at(-1)).toEqual({ exclude: ['Test'] })
    expect(container.textContent).toContain('not Test')

    rerender(renderCurrent(rerender))
    click(findOption('(none)'))
    expect(emitted.at(-1)).toEqual({ exclude: ['Test', null] })
    expect(container.textContent).toContain('not 2 selected')

    rerender(renderCurrent(rerender))
    click(findTab('Include'))
    expect(emitted.at(-1)).toEqual(['Test', null])
    expect(container.textContent).toContain('Test, (none)')
  })

  test('single-select (none) emits [null] distinct from cleared null and supports Exclude', () => {
    const emitted: FilterValue[] = []
    const { container, rerender } = mount(
      <SelectFilter
        filter={SINGLE_REGION}
        value={null}
        options={OPTIONS}
        loading={false}
        supportsConditions
        onChange={(next) => emitted.push(next)}
      />,
    )
    openSelectPopover(container)
    click(findOption('(none)'))
    expect(emitted.at(-1)).toEqual([null])

    rerender(
      <SelectFilter
        filter={SINGLE_REGION}
        value={[null]}
        options={OPTIONS}
        loading={false}
        supportsConditions
        onChange={(next) => emitted.push(next)}
      />,
    )
    expect(container.textContent).toContain('(none)')
    openSelectPopover(container)
    click(findTab('Exclude'))
    expect(emitted.at(-1)).toEqual({ exclude: [null] })
  })

  test('pins stale selections outside narrowed options with (outside filter) in Include and Exclude modes without mutating value', () => {
    const narrowed: FilterOptions[string] = {
      options: [{ value: 'Cid', label: 'Cid' }],
      error: null,
    }
    const emitted: FilterValue[] = []
    const { container, rerender } = mount(
      <SelectFilter
        filter={MULTI_REGION}
        value={['Ada', 'Cid']}
        options={narrowed}
        loading={false}
        supportsConditions
        onChange={(next) => emitted.push(next)}
      />,
    )
    expect(emitted).toEqual([])

    openSelectPopover(container)
    const optionEls = [...document.body.querySelectorAll('[role="option"]')]
    expect(optionEls).toHaveLength(2)
    expect(optionEls[0]!.textContent).toContain('Ada')
    expect(optionEls[0]!.textContent).toContain('(outside filter)')
    expect(optionEls[1]!.textContent).toContain('Cid')
    expect(optionEls[1]!.textContent).not.toContain('(outside filter)')

    click(optionEls[0])
    expect(emitted).toEqual([['Cid']])

    rerender(
      <SelectFilter
        filter={MULTI_REGION}
        value={{ exclude: ['Ada'] }}
        options={narrowed}
        loading={false}
        supportsConditions
        onChange={(next) => emitted.push(next)}
      />,
    )
    const excludeOptionEls = [...document.body.querySelectorAll('[role="option"]')]
    expect(excludeOptionEls[0]!.textContent).toContain('Ada')
    expect(excludeOptionEls[0]!.textContent).toContain('(outside filter)')

    rerender(
      <SelectFilter
        filter={MULTI_REGION}
        value={['Ada']}
        options={undefined}
        loading
        supportsConditions
        onChange={(next) => emitted.push(next)}
      />,
    )
    expect(document.body.textContent).not.toContain('(outside filter)')
  })

  test('FilterBar keeps open select options mounted without flashing skeletons when picking a linked parent filter', async () => {
    const owner: DashboardFilter = {
      id: 'owner',
      label: 'Owner',
      type: 'select',
      multiple: true,
      options: 'select distinct owner from deals where true [[and {{region: region}}]]',
    }
    const filters: DashboardFilter[] = [MULTI_REGION, owner]
    const initialOptions: FilterOptions = {
      region: {
        options: [
          { value: 'EMEA', label: 'EMEA' },
          { value: 'APAC', label: 'APAC' },
        ],
        error: null,
      },
      owner: {
        options: [
          { value: 'Ada', label: 'Ada' },
          { value: 'Ben', label: 'Ben' },
        ],
        error: null,
      },
    }
    let releaseRefetch!: (value: FilterOptions) => void
    const pendingRefetch = new Promise<FilterOptions>((resolve) => {
      releaseRefetch = resolve
    })
    const spy = spyOn(client, 'filterOptions').mockImplementation(() => pendingRefetch)
    cleanups.push(() => spy.mockRestore())

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Infinity } },
    })
    queryClient.setQueryData(queryKeys.dashboard.filterOptions('sales'), initialOptions)

    let state: Record<string, FilterValue> = {}
    const renderBar = (rerender?: (node: ReactNode) => void) => (
      <QueryClientProvider client={queryClient}>
        <FilterBar
          dashboardId="sales"
          filters={filters}
          state={state}
          onChange={(next) => {
            state = next
            rerender?.(renderBar(rerender))
          }}
          problems={{}}
        />
      </QueryClientProvider>
    )

    const { container, rerender } = mount(renderBar())
    cleanups.push(() => queryClient.clear())
    rerender(renderBar(rerender))

    openSelectPopover(container)
    const emeaBefore = findOption('EMEA')
    expect(emeaBefore).toBeDefined()

    click(emeaBefore)

    expect(findOption('EMEA') === emeaBefore).toBe(true)
    expect(document.body.querySelectorAll('[data-slot="skeleton"]')).toHaveLength(0)

    await act(async () => {
      releaseRefetch({
        ...initialOptions,
        owner: { options: [{ value: 'Ada', label: 'Ada' }], error: null },
      })
      await pendingRefetch
      await setImmediate()
    })
  })
})
