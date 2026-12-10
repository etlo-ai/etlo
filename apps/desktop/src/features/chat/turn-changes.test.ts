import { describe, expect, test } from 'bun:test'
import { keptChanges, widgetChange } from '~/features/value-changes/value-changes-fixtures'
import type { AgentUIMessage, HistoryEntry } from '~/lib/engine'
import { changedProject, hasValueChangeDetails, touchedArtifacts, turnChangesView } from './turn-changes'

const baseMessage: AgentUIMessage = {
  id: 'm1',
  role: 'assistant',
  metadata: { turnId: 'turn-1' },
  parts: [{ type: 'text', text: 'Done.' }],
}

function historyEntry(override: Partial<HistoryEntry> & Pick<HistoryEntry, 'id'>): HistoryEntry {
  return {
    title: 'Agent: update',
    at: '2026-12-02T12:00:00Z',
    author: 'Owner',
    turnId: null,
    undoneBy: null,
    undoes: null,
    files: [],
    ...override,
  }
}

describe('changedProject', () => {
  test('recognizes deletions, sources, and connectors in addition to saved models and dashboards', () => {
    const deletedDashboard: AgentUIMessage = {
      ...baseMessage,
      parts: [
        {
          type: 'tool-delete_dashboard',
          toolCallId: 'c1',
          state: 'output-available',
          input: { id: 'old' },
          output: { deleted: 'old' } as never,
        },
      ],
    }
    const refusedDashboard: AgentUIMessage = {
      ...baseMessage,
      parts: [
        {
          type: 'tool-save_dashboard',
          toolCallId: 'c2',
          state: 'output-available',
          input: { id: 'sales', title: 'Sales', blocks: [] } as never,
          output: { saved: false, errors: [{ widget: 'w1', error: 'bad sql' }] } as never,
        },
      ],
    }
    expect(changedProject(deletedDashboard)).toBe(true)
    expect(changedProject(refusedDashboard)).toBe(false)
    expect(changedProject(baseMessage)).toBe(false)
  })
})

describe('touchedArtifacts', () => {
  test('deduplicates model sql and json sidecar files into one artifact', () => {
    const artifacts = touchedArtifacts([
      { path: 'models/deals.sql', kind: 'model', name: 'deals', change: 'modified' },
      { path: 'models/deals.json', kind: 'model', name: 'deals', change: 'added' },
      { path: 'dashboards/sales.json', kind: 'dashboard', name: 'sales', change: 'added' },
      { path: 'dashboards/old.json', kind: 'dashboard', name: 'old', change: 'deleted' },
    ])
    expect(artifacts).toEqual([
      {
        key: 'model:deals',
        kind: 'model',
        label: 'models.deals',
        change: 'added',
        openDashboardId: null,
      },
      {
        key: 'dashboard:sales',
        kind: 'dashboard',
        label: 'sales',
        change: 'added',
        openDashboardId: 'sales',
      },
      {
        key: 'dashboard:old',
        kind: 'dashboard',
        label: 'old',
        change: 'deleted',
        openDashboardId: null,
      },
    ])
  })
})

describe('turnChangesView', () => {
  test('follows the undoneBy chain across Undo -> Redo -> Undo', () => {
    const origin = historyEntry({
      id: 'c1',
      turnId: 'turn-1',
      files: [{ path: 'dashboards/sales.json', kind: 'dashboard', name: 'sales', change: 'added' }],
    })
    expect(turnChangesView(baseMessage, [origin], undefined)).toMatchObject({
      headline: 'Created 1 dashboard',
      undone: false,
      action: { kind: 'undo', target: { id: 'c1' } },
    })

    const undoneOnce = [historyEntry({ ...origin, undoneBy: 'c2' }), historyEntry({ id: 'c2', undoes: 'c1' })]
    expect(turnChangesView(baseMessage, undoneOnce, undefined)).toMatchObject({
      undone: true,
      action: { kind: 'redo', target: { id: 'c2' } },
    })

    const redone = [
      historyEntry({ ...origin, undoneBy: 'c2' }),
      historyEntry({ id: 'c2', undoes: 'c1', undoneBy: 'c3' }),
      historyEntry({ id: 'c3', undoes: 'c2' }),
    ]
    expect(turnChangesView(baseMessage, redone, undefined)).toMatchObject({
      undone: false,
      action: { kind: 'undo', target: { id: 'c3' } },
    })
  })

  test('falls back to turnId undo when history has not loaded yet', () => {
    const saved: AgentUIMessage = {
      ...baseMessage,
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
    expect(turnChangesView(saved, undefined, undefined)).toMatchObject({
      headline: 'Project updated',
      undone: false,
      action: { kind: 'undo', target: { turnId: 'turn-1' } },
    })
  })

  test('prefers the artifact headline when a turn only added or deleted dashboards without changing existing values', () => {
    const created = historyEntry({
      id: 'c1',
      turnId: 'turn-1',
      files: [
        { path: 'dashboards/owners.json', kind: 'dashboard', name: 'owners', change: 'added' },
        { path: 'models/owner_quarters.sql', kind: 'model', name: 'owner_quarters', change: 'added' },
      ],
    })
    expect(turnChangesView(baseMessage, [created], keptChanges({ added: 7, unchanged: 15 }))).toMatchObject({
      headline: 'Created 1 dashboard · 1 model',
      hasValueDetails: true,
    })

    const deleted = historyEntry({
      id: 'c2',
      turnId: 'turn-1',
      files: [{ path: 'dashboards/old.json', kind: 'dashboard', name: 'old', change: 'deleted' }],
    })
    expect(turnChangesView(baseMessage, [deleted], keptChanges({ removed: 3, unchanged: 15 }))).toMatchObject(
      {
        headline: 'Deleted 1 dashboard',
        hasValueDetails: true,
      },
    )
  })

  test('marks value-change details expandable only when there is something to expand', () => {
    expect(hasValueChangeDetails(keptChanges({ unchanged: 10 }))).toBe(false)
    expect(hasValueChangeDetails(keptChanges({ changed: [widgetChange('Revenue')] }))).toBe(true)
    expect(
      hasValueChangeDetails(
        keptChanges({
          unchanged: 4,
          checkChanges: {
            added: [{ model: 'orders', id: 'c1', kind: 'unique', onFail: 'block', summary: 'id is unique' }],
            removed: [],
            downgraded: [],
            edited: [],
          },
        }),
      ),
    ).toBe(true)
  })
})
