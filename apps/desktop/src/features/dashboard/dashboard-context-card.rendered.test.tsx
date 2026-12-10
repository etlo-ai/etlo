import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import { clearSyncProgress, setSyncProgress } from '~/hooks/use-sync-progress'
import type { DashboardData, Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register({ url: 'http://localhost/' })
const actEnvironment = Object.getOwnPropertyDescriptor(globalThis, 'IS_REACT_ACT_ENVIRONMENT')
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { DashboardContextPopover } = await import('~/features/dashboard/dashboard-context-card')
const { HeaderActionsSlot } = await import('~/features/shell/header-actions')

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
  clearSyncProgress()
})

test('DashboardContextPopover opens source rows and actions from HeaderActions and shows a spinner while syncing', async () => {
  const STRIPE_SOURCE = {
    id: 'stripe',
    name: 'Stripe',
    connector: 'stripe',
    syncing: false,
    syncedAt: '2026-12-01T12:00:00Z',
    state: { kind: 'synced', at: '2026-12-01T12:00:00Z', warned: false },
    schedule: undefined,
    nextSyncAt: undefined,
    progress: null,
  } as unknown as DashboardData['sources'][number]

  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.overview, {
    sources: [STRIPE_SOURCE],
    dashboards: [],
  } as unknown as Overview)

  const headerSlot = document.createElement('div')
  const container = document.createElement('div')
  document.body.append(headerSlot, container)
  const root = createRoot(container)
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    headerSlot.remove()
    queryClient.clear()
  })

  let edited = 0
  act(() => {
    root.render(
      <QueryClientProvider client={queryClient}>
        <HeaderActionsSlot.Provider value={headerSlot}>
          <DashboardContextPopover
            sources={[STRIPE_SOURCE]}
            mayEdit
            roomToEdit
            editMode={false}
            inert={false}
            onEdit={() => {
              edited += 1
            }}
            onPreloadEditor={() => {}}
          />
        </HeaderActionsSlot.Provider>
      </QueryClientProvider>,
    )
  })

  const trigger = headerSlot.querySelector('[data-dashboard-menu-trigger]') as HTMLButtonElement | null
  expect(trigger).not.toBeNull()
  expect(headerSlot.querySelector('[data-slot="spinner"]')).toBeNull()

  await act(async () => {
    trigger!.click()
    await Promise.resolve()
  })

  const popover = document.querySelector('[data-dashboard-context-popover]')
  expect(popover?.textContent).toContain('Stripe')
  expect(popover?.textContent).toContain('Sync now')

  const editButton = [...(popover?.querySelectorAll('button') ?? [])].find(
    (button) => button.textContent?.trim() === 'Edit',
  ) as HTMLButtonElement | undefined
  expect(editButton).toBeDefined()
  act(() => editButton!.click())
  expect(edited).toBe(1)

  act(() => setSyncProgress('stripe', { message: '100 rows' }))
  expect(headerSlot.querySelector('[data-slot="spinner"]')).not.toBeNull()
})
