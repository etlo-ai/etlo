import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test'
import type { GraphNode } from '~/features/data/tables/lineage-flow-graph'
import { nodeHealthOf } from '~/features/data/tables/lineage-flow-nodes'
import type { ModelStatus, Overview } from '~/lib/engine'

const NOW = '2026-12-01T10:00:00.000Z'
const FIVE_MINUTES_AGO = '2026-12-01T09:55:00.000Z'

function modelNode(name: string): GraphNode {
  return {
    id: `models.${name}`,
    kind: 'model',
    label: `models.${name}`,
    detail: null,
    badge: 'Model',
    target: { kind: 'table', table: `models.${name}` },
    partial: false,
    layer: 1,
    lit: true,
    focus: true,
    rows: [],
    xPx: 0,
    yPx: 0,
    heightPx: 48,
  }
}

function modelStatus(overrides: Partial<ModelStatus> = {}): ModelStatus {
  return {
    name: 'deal_revenue',
    dependencies: [],
    builtAt: FIVE_MINUTES_AGO,
    error: null,
    rebuilt: false,
    build: { kind: 'not-run' },
    checkStatus: 'none',
    heldLive: false,
    ...overrides,
  }
}

function overviewWithModels(models: ModelStatus[]): Overview {
  return {
    workspace: '/tmp/demo',
    sources: [],
    models,
    dashboards: [],
  } as unknown as Overview
}

beforeEach(() => {
  setSystemTime(new Date(NOW))
})

afterEach(() => {
  setSystemTime()
})

describe('nodeHealthOf for model nodes', () => {
  test('a blocked model holding its last passing build shows blocked status even when error is set', () => {
    const overview = overviewWithModels([
      modelStatus({
        name: 'deal_revenue',
        error: 'Model "deal_revenue" failed blocking checks: unique_id (2 offending rows)',
        checkStatus: 'blocked',
        heldLive: true,
      }),
    ])

    expect(nodeHealthOf(modelNode('deal_revenue'), overview)).toEqual({
      tone: 'failed',
      label: 'Blocked · serving last passing build',
    })
  })

  test('a blocked model without a held live build still shows blocked check status instead of generic error', () => {
    const overview = overviewWithModels([
      modelStatus({
        name: 'deal_revenue',
        error: 'Model "deal_revenue" failed blocking checks: not_null (1 offending row)',
        checkStatus: 'blocked',
        heldLive: false,
      }),
    ])

    expect(nodeHealthOf(modelNode('deal_revenue'), overview)).toEqual({
      tone: 'failed',
      label: 'Checks blocked · built 5 minutes ago',
    })
  })

  test('a model build failure without blocked checks shows failed tone and the first line of the error', () => {
    const error = 'Binder Error: column "amount" not found\nLINE 1: select amount from hubspot.deals'
    for (const checkStatus of ['none', 'passing', 'warning'] as const) {
      const overview = overviewWithModels([
        modelStatus({
          name: 'deal_revenue',
          error,
          checkStatus,
          heldLive: false,
        }),
      ])

      expect(nodeHealthOf(modelNode('deal_revenue'), overview)).toEqual({
        tone: 'failed',
        label: 'Binder Error: column "amount" not found',
      })
    }
  })

  test('warning checks and healthy models retain their tones and labels', () => {
    const overview = overviewWithModels([
      modelStatus({ name: 'warned', checkStatus: 'warning' }),
      modelStatus({ name: 'passing', checkStatus: 'passing' }),
      modelStatus({ name: 'plain', checkStatus: 'none' }),
    ])

    expect(nodeHealthOf(modelNode('warned'), overview)).toEqual({
      tone: 'warning',
      label: 'Checks warning · built 5 minutes ago',
    })
    expect(nodeHealthOf(modelNode('passing'), overview)).toEqual({
      tone: 'ok',
      label: 'Checks passing · built 5 minutes ago',
    })
    expect(nodeHealthOf(modelNode('plain'), overview)).toEqual({
      tone: 'ok',
      label: 'Built 5 minutes ago · healthy',
    })
  })
})
