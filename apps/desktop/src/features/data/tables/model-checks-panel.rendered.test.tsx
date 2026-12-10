import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, spyOn, test } from 'bun:test'
import { act } from 'react'
import { notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { EditorColumnSlot } from '~/features/shell/editor-column'
import { client, type Me, type ModelChecksDetail, type ModelStatus, type Overview } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ModelChecksPanel } = await import('~/features/data/tables/model-checks-panel')
const { DataView } = await import('~/features/data/data-view')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

function meFixture(role: Me['role']): Me {
  return {
    subject: { id: `user-${role}`, name: role },
    role,
    workspace: { id: 'ws', name: 'Demo' },
  }
}

function modelStatusFixture(overrides: Partial<ModelStatus> = {}): ModelStatus {
  return {
    name: 'deals',
    dependencies: ['hubspot.deals'],
    builtAt: '2026-11-29T12:00:00.000Z',
    error: null,
    rebuilt: false,
    build: { kind: 'reused', earlierMs: 12 },
    checkStatus: 'passing',
    heldLive: false,
    ...overrides,
  }
}

function renderModelChecks(options: {
  detail: ModelChecksDetail
  modelStatus?: ModelStatus
  role: Me['role']
}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.me, meFixture(options.role))
  queryClient.setQueryData(queryKeys.modelChecks.one(options.detail.model), options.detail)
  const asked: string[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <EditorColumnSlot
          value={{
            settings: null,
            composer: null,
            roomToEdit: true,
            askAgent: () => {},
            prefillAgent: () => {},
            askInNewChat: (text) => asked.push(text),
            prefillInNewChat: () => {},
          }}
        >
          <ModelChecksPanel modelName={options.detail.model} modelStatus={options.modelStatus} />
        </EditorColumnSlot>
      </QueryClientProvider>,
    ),
  )
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
  })
  return {
    container,
    asked,
    queryClient,
    text: () => container.textContent ?? '',
    findButton: (label: string) =>
      [...container.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label)),
  }
}

test('passing state shows passing badge, check list, last run time, and no Fix with agent button', () => {
  const detail: ModelChecksDetail = {
    model: 'deals',
    status: 'passing',
    heldLive: false,
    sidecarError: null,
    ranAt: '2026-11-29T12:00:00.000Z',
    durationMs: 18,
    definitions: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    checks: [
      {
        id: 'unique_id',
        kind: 'unique',
        onFail: 'block',
        status: 'passed',
        durationMs: 18,
      },
    ],
  }
  const view = renderModelChecks({ detail, modelStatus: modelStatusFixture(), role: 'member' })

  expect(view.text()).toContain('Passing')
  expect(view.text()).toContain('unique_id')
  expect(view.text()).toContain('Passed')
  expect(view.text()).toContain('Last run')
  expect(view.findButton('Fix')).toBeUndefined()

  const warningsFilter = view.findButton('Warnings')
  expect(warningsFilter).toBeDefined()
  act(() => warningsFilter!.click())
  expect(view.text()).toContain('No checks match this filter.')
  expect(view.text()).not.toContain('0 offending rows on the latest build.')
})

test('warning state shows warning badge, offending count, masked sample rows, and role-gated Fix with agent', () => {
  const detail: ModelChecksDetail = {
    model: 'deals',
    status: 'warning',
    heldLive: false,
    sidecarError: null,
    ranAt: '2026-11-29T12:00:00.000Z',
    durationMs: 24,
    definitions: [
      {
        id: 'known_stage',
        kind: 'accepted_values',
        column: 'stage',
        values: ['open', 'won'],
        onFail: 'warn',
      },
    ],
    checks: [
      {
        id: 'known_stage',
        kind: 'accepted_values',
        onFail: 'warn',
        status: 'failed',
        offendingCount: 5,
        samplesHidden: false,
        sampleRows: [
          { id: 10, stage: 'mystery', token: '***' },
          { id: 11, stage: 'other', token: '***' },
          { id: 12, stage: 'draft', token: '***' },
        ],
        durationMs: 24,
      },
    ],
  }

  const memberView = renderModelChecks({
    detail,
    modelStatus: modelStatusFixture({ checkStatus: 'warning' }),
    role: 'member',
  })
  expect(memberView.text()).toContain('Warning')
  expect(memberView.text()).toContain('5 offending rows')
  expect(memberView.text()).toContain('mystery')
  expect(memberView.text()).toContain('***')
  expect(memberView.findButton('Fix')).toBeDefined()

  const viewerView = renderModelChecks({
    detail,
    modelStatus: modelStatusFixture({ checkStatus: 'warning' }),
    role: 'viewer',
  })
  expect(viewerView.text()).toContain('Warning')
  expect(viewerView.text()).toContain('5 offending rows')
  expect(viewerView.text()).toContain('***')
  expect(viewerView.findButton('Fix')).toBeUndefined()
})

test('blocked state with heldLive shows held-live notice, up to 3 masked sample rows, and opens repair chat for member while hiding button for viewer', async () => {
  const repairSpy = spyOn(client.models, 'repair').mockResolvedValue({
    message: 'Fix with agent: the model models.deals failed.',
  })
  cleanups.push(() => repairSpy.mockRestore())

  const detail: ModelChecksDetail = {
    model: 'deals',
    status: 'blocked',
    heldLive: true,
    sidecarError: null,
    ranAt: '2026-11-29T12:00:00.000Z',
    durationMs: 42,
    definitions: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
    checks: [
      {
        id: 'unique_id',
        kind: 'unique',
        onFail: 'block',
        status: 'failed',
        offendingCount: 4,
        samplesHidden: false,
        sampleRows: [
          { id: 1, duplicate_count: 2 },
          { id: 2, duplicate_count: 3 },
          { id: 3, duplicate_count: 2 },
          { id: 4, duplicate_count: 2 },
        ],
        durationMs: 42,
      },
    ],
  }

  const memberView = renderModelChecks({
    detail,
    modelStatus: modelStatusFixture({
      checkStatus: 'blocked',
      heldLive: true,
      error: 'Model "deals" failed',
    }),
    role: 'member',
  })
  expect(memberView.text()).toContain('Blocked')
  expect(memberView.text()).toContain('last passing build')
  expect(memberView.text()).toContain('4 offending rows')
  const sampleRows = memberView.container.querySelectorAll('tbody tr')
  expect(sampleRows).toHaveLength(3)

  const button = memberView.findButton('Fix')
  expect(button).toBeDefined()
  notifyManager.setScheduler((cb) => cb())
  cleanups.push(() => notifyManager.setScheduler((cb) => setTimeout(cb, 0)))
  const settled = Promise.withResolvers<void>()
  const stop = memberView.queryClient.getMutationCache().subscribe((event) => {
    if (event.type === 'updated' && event.mutation.state.status === 'success') {
      stop()
      settled.resolve()
    }
  })
  await act(async () => {
    button!.click()
    await settled.promise
  })
  expect(repairSpy).toHaveBeenCalledWith('deals')
  expect(memberView.asked).toEqual(['Fix with agent: the model models.deals failed.'])

  const viewerView = renderModelChecks({
    detail,
    modelStatus: modelStatusFixture({ checkStatus: 'blocked', heldLive: true }),
    role: 'viewer',
  })
  expect(viewerView.text()).toContain('Blocked')
  expect(viewerView.text()).toContain('last passing build')
  expect(viewerView.findButton('Fix')).toBeUndefined()
})

test('unreadable sidecar state surfaces the sidecar error clearly and hides Fix with agent for viewers', () => {
  const detail: ModelChecksDetail = {
    model: 'deals',
    status: 'blocked',
    heldLive: true,
    sidecarError: 'models/deals.json is not valid JSON: Unexpected end of JSON input',
    ranAt: '2026-11-29T12:00:00.000Z',
    durationMs: 3,
    definitions: [],
    checks: [],
  }

  const adminView = renderModelChecks({
    detail,
    modelStatus: modelStatusFixture({
      checkStatus: 'blocked',
      heldLive: true,
      error: detail.sidecarError,
    }),
    role: 'admin',
  })
  expect(adminView.text()).toContain('Unreadable checks file')
  expect(adminView.text()).toContain('models/deals.json is not valid JSON')
  expect(adminView.findButton('Fix')).toBeDefined()

  const viewerView = renderModelChecks({ detail, role: 'viewer' })
  expect(viewerView.text()).toContain('models/deals.json is not valid JSON')
  expect(viewerView.findButton('Fix')).toBeUndefined()
})

test('DataView Models section shows check health badges and gates Fix with agent by role', () => {
  const overview = {
    workspace: '/tmp/demo',
    sources: [],
    dashboards: [],
    browserHost: false,
    models: [
      modelStatusFixture({ name: 'good_model', checkStatus: 'passing' }),
      modelStatusFixture({ name: 'warn_model', checkStatus: 'warning' }),
      modelStatusFixture({
        name: 'blocked_model',
        checkStatus: 'blocked',
        heldLive: true,
        error: 'Model "blocked_model" failed blocking checks',
      }),
    ],
  } as unknown as Overview

  const renderFor = (role: Me['role']) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity, retry: false } },
    })
    queryClient.setQueryData(queryKeys.me, meFixture(role))
    queryClient.setQueryData(queryKeys.connectors, [])
    queryClient.setQueryData(queryKeys.projectContext, { kind: 'missing', markdown: '', bytes: 0 })
    const container = document.createElement('div')
    document.body.append(container)
    const root = createRoot(container)
    act(() =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <DataView overview={overview} onOpenTable={() => {}} onBrowseCommunity={() => {}} />
        </QueryClientProvider>,
      ),
    )
    cleanups.push(() => {
      act(() => root.unmount())
      container.remove()
      queryClient.clear()
    })
    return {
      text: () => container.textContent ?? '',
      fixButtons: () =>
        [...container.querySelectorAll('button')].filter((btn) => btn.textContent?.trim() === 'Fix'),
    }
  }

  const memberView = renderFor('member')
  expect(memberView.text()).toContain('Passing')
  expect(memberView.text()).toContain('Warning')
  expect(memberView.text()).toContain('Blocked')
  expect(memberView.fixButtons()).toHaveLength(2)

  const viewerView = renderFor('viewer')
  expect(viewerView.text()).toContain('Passing')
  expect(viewerView.text()).toContain('Warning')
  expect(viewerView.text()).toContain('Blocked')
  expect(viewerView.fixButtons()).toHaveLength(0)
})
