import { expect, test } from 'bun:test'
import { browseConnectors, type Browsable } from './connector-browse'

const connector = (entry: Partial<Browsable> & { id: string }): Browsable => ({
  name: entry.id,
  description: '',
  category: null,
  errors: [],
  ...entry,
})

const all = { search: '', category: null }

test('with nothing typed, the project’s own connectors come first, then the rest by name', () => {
  const connectors = [
    connector({ id: 'zendesk', name: 'Zendesk', category: 'support' }),
    connector({ id: 'csv', name: 'CSV file', origin: 'builtin' }),
    connector({ id: 'tracker', name: 'Our tracker', origin: 'project' }),
    connector({ id: 'attio', name: 'Attio', category: 'crm' }),
  ]

  const { connectors: listed } = browseConnectors(connectors, all)

  expect(listed.map((c) => c.name)).toEqual(['Our tracker', 'Attio', 'CSV file', 'Zendesk'])
})

test('a connector whose spec has errors is never offered', () => {
  const connectors = [
    connector({ id: 'attio', name: 'Attio' }),
    connector({ id: 'broken', name: 'Broken', origin: 'project', errors: ['streams: Too small'] }),
  ]

  const { connectors: listed, total } = browseConnectors(connectors, all)

  expect(listed.map((c) => c.id)).toEqual(['attio'])
  expect(total).toBe(1)
})

const CATEGORIES = ['crm', 'billing', 'support', 'marketing', 'finance'] as const

const community = [
  connector({ id: 'hubspot', name: 'HubSpot', category: 'crm', description: 'Contacts and deals.' }),
  connector({ id: 'github', name: 'GitHub', category: 'developer_tools', description: 'Issues and pulls.' }),
  connector({ id: 'zapier_tables', name: 'Zapier Tables', description: 'Rows from a hub of automations.' }),
  connector({ id: 'stripe', name: 'Stripe', category: 'billing', description: 'Charges and invoices.' }),
  connector({ id: 'chargebee', name: 'Chargebee', category: 'billing', description: 'Subscriptions.' }),
  connector({ id: 'intercom', name: 'Intercom', category: 'support', description: 'Conversations.' }),
  ...Array.from({ length: 194 }, (_, i) =>
    connector({
      id: `tool_${i}`,
      name: `Tool ${i}`,
      category: CATEGORIES[i % CATEGORIES.length],
      description: 'Records from a tool.',
    }),
  ),
]

test('a search finds connectors by the start of their name first, then anywhere in it, then by what they sync', () => {
  const { connectors: listed } = browseConnectors(community, { search: 'HUB', category: null })

  expect(listed.map((c) => c.id)).toEqual(['hubspot', 'github', 'zapier_tables'])
})

test('a category’s label matches what is typed, as a connector’s name does', () => {
  const found = browseConnectors(community, { search: 'billing', category: null }).connectors

  expect(found).toHaveLength(41)
  expect(found.every((c) => c.category === 'billing')).toBe(true)
})

test('each word typed must match somewhere, so a second word narrows the list', () => {
  const words = (search: string) =>
    browseConnectors(community, { search, category: null }).connectors.map((c) => c.id)

  expect(words('billing invoices')).toEqual(['stripe'])
  expect(words('  hubspot   deals ')).toEqual(['hubspot'])
})

test('a category tab lists only its connectors, and every tab counts what the search matches in it', () => {
  const billing = browseConnectors(community, { search: 'charge', category: 'billing' })
  expect(billing.connectors.map((c) => c.id)).toEqual(['chargebee', 'stripe'])

  const anything = browseConnectors(community, { search: 'charge', category: null })
  expect(anything.total).toBe(2)
  expect(anything.categories).toEqual([{ category: 'billing', label: 'Billing', count: 2 }])

  const emptied = browseConnectors(community, { search: 'hubspot', category: 'support' })
  expect(emptied.connectors).toEqual([])
  expect(emptied.categories).toEqual([
    { category: 'crm', label: 'CRM', count: 1 },
    { category: 'support', label: 'Support', count: 0 },
  ])
})
