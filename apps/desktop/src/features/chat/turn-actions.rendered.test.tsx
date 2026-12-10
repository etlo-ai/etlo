import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, expect, test } from 'bun:test'
import { act } from 'react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { TurnChangesCard } from '~/features/chat/turn-changes-card'
import { keptChanges, widgetChange } from '~/features/value-changes/value-changes-fixtures'
import type { AgentUIMessage, HistoryEntry, Overview, SourceOverview, TurnValueChanges } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')

afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const answered: AgentUIMessage = {
  id: 'm1',
  role: 'assistant',
  metadata: { turnId: 'turn-1' },
  parts: [{ type: 'text', text: 'Here is what deals look like.' }],
}

const savedModel: AgentUIMessage = {
  ...answered,
  parts: [
    {
      type: 'tool-save_model',
      toolCallId: 'c1',
      state: 'output-available',
      input: { name: 'deals', sql: 'select 1' },
      output: {} as never,
    },
  ],
}

const overview = {
  sources: [{ id: 'shopify', name: 'Shopify' } as SourceOverview],
  dashboards: [],
} as unknown as Overview

function shown(message: AgentUIMessage, stored: TurnValueChanges, history: HistoryEntry[] = []) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  queryClient.setQueryData(queryKeys.valueChanges.turn('turn-1'), stored)
  queryClient.setQueryData(queryKeys.history.list, history)
  queryClient.setQueryData(queryKeys.overview, overview)
  const opened: string[] = []
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <TurnChangesCard message={message} onOpenDashboard={(id) => opened.push(id)} />
      </QueryClientProvider>,
    ),
  )
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
    queryClient.clear()
  })
  const button = (text: string) =>
    [...container.querySelectorAll('button')].find(
      (candidate) => candidate.textContent?.includes(text) || candidate.getAttribute('aria-label') === text,
    )
  return {
    text: () => container.textContent ?? '',
    click: (text: string) => act(() => button(text)?.click()),
    expanded: (text: string) => button(text)?.getAttribute('aria-expanded') === 'true',
    overviewObservers: () =>
      queryClient.getQueryCache().find({ queryKey: queryKeys.overview })?.getObserversCount() ?? 0,
    opened,
  }
}

const moved: TurnValueChanges = {
  kind: 'kept',
  changes: keptChanges({
    changed: [
      widgetChange('Revenue', {
        changes: [
          {
            kind: 'values',
            columns: [{ column: 'value', before: 10, after: 12, format: { format: 'currency' } }],
          },
        ],
      }),
      widgetChange('Deals'),
      widgetChange('Win rate'),
    ],
    notListed: 1,
    unchanged: 11,
  }),
}

test('after a turn that moved values, the card starts folded beside Undo, unfolds to the list, and folds back', () => {
  const view = shown(savedModel, moved)
  expect(view.text()).toContain('Undo')
  expect(view.text()).toContain('4 widgets changed')
  expect(view.expanded('4 widgets changed')).toBe(false)
  expect(view.text()).not.toContain('Revenue')
  view.click('4 widgets changed')
  expect(view.expanded('4 widgets changed')).toBe(true)
  expect(view.text()).toContain('Revenue')
  expect(view.text()).toContain('$10 → $12+20%')
  view.click('4 widgets changed')
  expect(view.expanded('4 widgets changed')).toBe(false)
})

test('an entry of the open list opens its dashboard', () => {
  const view = shown(savedModel, moved)
  view.click('4 widgets changed')
  view.click('Open Sales')
  expect(view.opened).toEqual(['sales'])
})

test('a turn with history shows artifact chips, opens dashboards from them, and switches Undo to Redo when undone', () => {
  const origin: HistoryEntry = {
    id: 'c1',
    title: 'Agent: build sales',
    at: '2026-12-02T12:00:00Z',
    author: 'Owner',
    turnId: 'turn-1',
    undoneBy: null,
    undoes: null,
    files: [
      { path: 'dashboards/sales.json', kind: 'dashboard', name: 'sales', change: 'added' },
      { path: 'models/deals.sql', kind: 'model', name: 'deals', change: 'modified' },
    ],
  }
  const applied = shown(answered, { kind: 'nothing-to-show' }, [origin])
  expect(applied.text()).toContain('Updated 1 dashboard · 1 model')
  expect(applied.text()).toContain('models.deals')
  expect(applied.text()).toContain('Undo')
  applied.click('sales')
  expect(applied.opened).toEqual(['sales'])

  const undone = shown(answered, { kind: 'nothing-to-show' }, [
    { ...origin, undoneBy: 'c2' },
    { ...origin, id: 'c2', turnId: null, undoes: 'c1', undoneBy: null, files: [] },
  ])
  expect(undone.text()).toContain('Undone')
  expect(undone.text()).toContain('Redo')
})

test('a turn that changed a model without moving a value shows "No dashboard changed"', () => {
  const view = shown(savedModel, { kind: 'kept', changes: keptChanges({ unchanged: 15 }) })
  expect(view.text()).toContain('No dashboard changed')
})

test('a turn with value changes kept shows the line even when the message saved nothing itself', () => {
  expect(shown(answered, moved).text()).toContain('4 widgets changed')
})

test('the open list ends with the others a sync moved, named by the source’s name, and notes a listed widget it moved too', () => {
  const view = shown(savedModel, {
    kind: 'kept',
    changes: keptChanges({
      changed: [widgetChange('Revenue', { alsoMovedBy: [{ kind: 'sync', source: 'shopify' }] })],
      unchanged: 8,
      othersMoved: { widgets: 3, causes: [{ kind: 'sync', source: 'shopify', widgets: 3 }] },
    }),
  })
  expect(view.text()).toContain('1 widget changed on Sales')
  expect(view.text()).not.toContain('others moved')
  view.click('1 widget changed')
  expect(view.text()).toContain('New data also arrived: Shopify synced')
  expect(view.text()).toEndWith('3 others moved because Shopify synced')
})

test('a turn with nothing kept shows a card with Undo when it saved a change', () => {
  const view = shown(savedModel, { kind: 'nothing-to-show' })
  expect(view.text()).toContain('Project updated')
  expect(view.text()).toContain('Undo')
})

test('a turn with nothing kept that saved nothing shows no footer', () => {
  expect(shown(answered, { kind: 'nothing-to-show' }).text()).toBe('')
})

test('a turn that removed or downgraded model checks shows an explicit warning beside Undo and details when opened', () => {
  const view = shown(savedModel, {
    kind: 'kept',
    changes: keptChanges({
      unchanged: 4,
      checkChanges: {
        added: [],
        removed: [
          {
            model: 'orders',
            id: 'not_null_amount',
            kind: 'not_null',
            onFail: 'block',
            summary: 'amount is never empty',
          },
        ],
        downgraded: [
          {
            model: 'orders',
            id: 'unique_id',
            kind: 'unique',
            summary: 'id is unique',
            from: 'block',
            to: 'warn',
          },
        ],
        edited: [],
      },
    }),
  })
  expect(view.text()).toContain('Undo')
  expect(view.text()).toContain('1 check removed · 1 check downgraded')
  view.click('No dashboard changed')
  expect(view.text()).toContain('amount is never empty')
  expect(view.text()).toContain('removed')
  expect(view.text()).toContain('id is unique')
  expect(view.text()).toContain('now only warns')
})

test('a turn that only added checks shows no removed or downgraded warning beside Undo', () => {
  const view = shown(savedModel, {
    kind: 'kept',
    changes: keptChanges({
      unchanged: 4,
      checkChanges: {
        added: [
          { model: 'orders', id: 'unique_id', kind: 'unique', onFail: 'block', summary: 'id is unique' },
        ],
        removed: [],
        downgraded: [],
        edited: [],
      },
    }),
  })
  expect(view.text()).toContain('Undo')
  expect(view.text()).not.toContain('check removed')
  expect(view.text()).not.toContain('check downgraded')
})

test('TurnActions does not subscribe to overview until its value-changes list is opened', () => {
  const closed = shown(savedModel, moved)
  expect(closed.overviewObservers()).toBe(0)
  closed.click('4 widgets changed')
  expect(closed.overviewObservers()).toBe(1)
})
