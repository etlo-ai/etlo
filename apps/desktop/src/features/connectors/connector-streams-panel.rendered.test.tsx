import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test'
import { act } from 'react'
import type { ConnectorDetail, ConnectorSummary } from '~/lib/engine'

GlobalRegistrator.register()
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { ConnectorStreamsPanel } = await import('~/features/connectors/connector-streams-panel')

beforeAll(() => {
  if (!GlobalRegistrator.isRegistered) GlobalRegistrator.register()
})
afterAll(() => GlobalRegistrator.unregister())

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const CONNECTOR = {
  id: 'cards',
  name: 'Cards',
  origin: 'project',
  streams: [
    {
      name: 'card',
      syncMode: 'incremental',
      primaryKey: ['id'],
      columns: 4,
      parent: null,
      script: null,
      problems: [],
    },
  ],
} as unknown as ConnectorSummary

const STREAM_DETAILS: ConnectorDetail['streamDetails'] = {
  card: {
    cursorColumn: 'updated_at',
    columns: [
      { name: 'id', type: 'VARCHAR', role: 'pk', description: 'Unique card identifier' },
      { name: 'updated_at', type: 'TIMESTAMP', role: 'cursor', description: null },
      { name: 'price_usd', type: 'DOUBLE', role: null, description: 'USD market price' },
    ],
    childTables: [
      {
        name: 'card_artist_id',
        parentKey: ['card_id'],
        columns: [
          { name: 'card_id', type: 'VARCHAR', role: 'fk', description: null },
          { name: 'value', type: 'VARCHAR', role: null, description: 'Artist identifier' },
        ],
      },
    ],
  },
}

function renderPanel() {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  act(() => {
    root.render(
      <ConnectorStreamsPanel connector={CONNECTOR} streamDetails={STREAM_DETAILS} loading={false} />,
    )
  })
  cleanups.push(() => {
    act(() => root.unmount())
    container.remove()
  })
  return {
    bodyText: () => document.body.textContent ?? '',
    buttonByLabel: (label: string) =>
      container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`),
    closeDialog: () => {
      const close = [...document.body.querySelectorAll('button')].find((btn) => btn.textContent === 'Close')
      expect(close).toBeDefined()
      act(() => close!.click())
    },
  }
}

test('keeps child tables collapsed inline behind the toggle and opens columns in a dialog per row', () => {
  const view = renderPanel()

  expect(view.bodyText()).toContain('card')
  expect(view.bodyText()).toContain('1 child table')
  expect(view.bodyText()).not.toContain('card_artist_id')
  expect(view.bodyText()).not.toContain('Unique card identifier')

  const childToggle = view.buttonByLabel('Show 1 child table of card')
  expect(childToggle).not.toBeNull()
  act(() => childToggle!.click())

  expect(view.bodyText()).toContain('card_artist_id')
  expect(view.bodyText()).not.toContain('Unique card identifier')

  const parentRow = view.buttonByLabel('Inspect columns of card')
  expect(parentRow).not.toBeNull()
  act(() => parentRow!.click())

  expect(view.bodyText()).toContain('Incremental stream')
  expect(view.bodyText()).toContain('Column3')
  expect(view.bodyText()).toContain('Unique card identifier')
  expect(view.bodyText()).toContain('price_usd')
  expect(view.bodyText()).toContain('cursor')
  expect(view.bodyText()).toContain('timestamp')

  view.closeDialog()
  expect(view.bodyText()).not.toContain('Unique card identifier')

  const childRow = view.buttonByLabel('Inspect columns of card_artist_id')
  expect(childRow).not.toBeNull()
  act(() => childRow!.click())

  expect(view.bodyText()).toContain('Child table of card')
  expect(view.bodyText()).toContain('Column2')
  expect(view.bodyText()).toContain('card_id')
  expect(view.bodyText()).toContain('fk')
  expect(view.bodyText()).toContain('Artist identifier')
})
