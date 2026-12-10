import { expect, test } from 'bun:test'
import { buildConnectorRequest, showsBuildEntry, showsWebsiteEntry, WEBSITE_REQUEST } from './agent-entries'

test('the Website entry shows with nothing typed and in All, and never under a category tab', () => {
  expect(showsWebsiteEntry({ search: '', category: null }, 12)).toBe(true)
  expect(showsWebsiteEntry({ search: '', category: 'crm' }, 3)).toBe(false)
})

test('the Website entry shows for searches about websites, and not for a tool’s name that matches', () => {
  for (const search of [
    'web',
    'Website',
    'site',
    'scrape',
    'scraper',
    'page',
    'https://example.com',
    'html',
  ]) {
    expect(showsWebsiteEntry({ search, category: null }, 0)).toBe(true)
  }
  for (const search of ['stripe', 'hubspot', 'csv']) {
    expect(showsWebsiteEntry({ search, category: null }, 1)).toBe(false)
  }
})

test('a search about websites shows the Website entry beside the connectors it also matches', () => {
  expect(showsWebsiteEntry({ search: 'web', category: null }, 2)).toBe(true)
  expect(showsWebsiteEntry({ search: 'Scrape a page', category: null }, 1)).toBe(true)
  expect(showsWebsiteEntry({ search: 'shopify', category: null }, 1)).toBe(false)
})

test('a search no connector matches shows the Website entry, since what the user is after may be a site', () => {
  expect(showsWebsiteEntry({ search: 'acme', category: null }, 0)).toBe(true)
  expect(showsWebsiteEntry({ search: 'acme', category: 'crm' }, 0)).toBe(false)
})

test('Build a connector is always in All, and under a tab only when nothing there matches', () => {
  expect(showsBuildEntry({ search: '', category: null }, 12)).toBe(true)
  expect(showsBuildEntry({ search: 'stripe', category: null }, 1)).toBe(true)
  expect(showsBuildEntry({ search: '', category: 'crm' }, 3)).toBe(false)
  expect(showsBuildEntry({ search: 'acme', category: 'crm' }, 0)).toBe(true)
})

test('the Website request ends where the user types the address', () => {
  expect(WEBSITE_REQUEST.endsWith('website ')).toBe(true)
})

test('a search that found nothing starts Build a connector’s request with the tool filled in', () => {
  expect(buildConnectorRequest(' Acme Billing ')).toBe('Build a connector for Acme Billing')
})
