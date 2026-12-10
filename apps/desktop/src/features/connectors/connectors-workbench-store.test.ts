import { describe, expect, test } from 'bun:test'
import type { StreamColumnDetail } from '~/lib/engine'
import {
  createStreamChildrenStore,
  createStreamTableDialogStore,
  filterStreamColumns,
  formatConnectorHosts,
} from './connectors-workbench-store'

const COLUMNS: StreamColumnDetail[] = [
  { name: 'id', type: 'VARCHAR', role: 'pk', description: 'Unique card identifier' },
  { name: 'updated_at', type: 'TIMESTAMP', role: 'cursor', description: null },
  { name: 'price_usd', type: 'DOUBLE', role: null, description: 'Latest market price in USD' },
  { name: 'card_id', type: 'VARCHAR', role: 'fk', description: null },
]

describe('filterStreamColumns', () => {
  test('matches column name, formatted type, role, and description', () => {
    expect(filterStreamColumns(COLUMNS, '')).toEqual(COLUMNS)
    expect(filterStreamColumns(COLUMNS, 'price').map((c) => c.name)).toEqual(['price_usd'])
    expect(filterStreamColumns(COLUMNS, 'timestamp').map((c) => c.name)).toEqual(['updated_at'])
    expect(filterStreamColumns(COLUMNS, 'number').map((c) => c.name)).toEqual(['price_usd'])
    expect(filterStreamColumns(COLUMNS, 'cursor').map((c) => c.name)).toEqual(['updated_at'])
    expect(filterStreamColumns(COLUMNS, 'fk').map((c) => c.name)).toEqual(['card_id'])
    expect(filterStreamColumns(COLUMNS, 'market').map((c) => c.name)).toEqual(['price_usd'])
  })
})

describe('createStreamChildrenStore', () => {
  test('starts collapsed and toggles expanded stream child tables', () => {
    const store = createStreamChildrenStore()
    expect(store.getSnapshot().size).toBe(0)

    store.toggle('card')
    expect(store.getSnapshot().has('card')).toBe(true)

    store.toggle('card')
    expect(store.getSnapshot().has('card')).toBe(false)
  })
})

describe('createStreamTableDialogStore', () => {
  test('opens a table, filters its columns, and resets the filter on switch or close', () => {
    const store = createStreamTableDialogStore()
    expect(store.getSnapshot()).toEqual({ selectedTable: null, filter: '' })

    store.open('card')
    store.setFilter('price')
    expect(store.getSnapshot()).toEqual({ selectedTable: 'card', filter: 'price' })

    store.open('card_artist_id')
    expect(store.getSnapshot()).toEqual({ selectedTable: 'card_artist_id', filter: '' })

    store.close()
    expect(store.getSnapshot()).toEqual({ selectedTable: null, filter: '' })
  })
})

describe('formatConnectorHosts', () => {
  test('humanizes empty and templated host declarations', () => {
    expect(formatConnectorHosts([])).toEqual({
      kind: 'none',
      text: 'No network access',
      mono: false,
    })
    expect(formatConnectorHosts(['{{ config.host }}:{{ config.port }}'])).toEqual({
      kind: 'configured',
      text: 'Configured per source',
      mono: false,
    })
    expect(formatConnectorHosts(['api.stripe.com'])).toEqual({
      kind: 'fixed',
      text: 'api.stripe.com',
      mono: true,
    })
  })
})
