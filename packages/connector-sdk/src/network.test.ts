import { expect, test } from 'bun:test'
import { browserRefusal, maskedBySession, type BrowserRequest, type BrowserRules } from './network.ts'

const rules: BrowserRules = {
  hosts: [{ host: 'shop.example.com', kind: 'fixed' }],
  allowPrivateNetwork: false,
  networkAccess: 'public',
  scriptHosts: ['cdn.example.net'],
  posts: ['/api/search'],
}

const request = (method: string, url: string, more: Partial<BrowserRequest> = {}): BrowserRequest => ({
  url: new URL(url),
  method,
  script: false,
  ...more,
})

const goes = (sent: BrowserRequest) => browserRefusal(rules, sent) === null

test("a page shown to sign in may POST anywhere on the connector's hosts, and nowhere else", () => {
  const login = 'https://shop.example.com/login'

  expect(goes(request('POST', login, { signingIn: true }))).toBe(true)
  expect(goes(request('POST', login))).toBe(false)
  expect(goes(request('POST', login, { signingIn: false }))).toBe(false)
  expect(goes(request('PUT', login, { signingIn: true }))).toBe(false)
  expect(goes(request('POST', 'https://tracker.example.org/login', { signingIn: true }))).toBe(false)
  expect(goes(request('POST', 'https://cdn.example.net/login', { signingIn: true }))).toBe(false)
})

test('a CORS preflight goes only when the request it asks for would', () => {
  const search = 'https://shop.example.com/api/search'
  const orders = 'https://shop.example.com/api/orders'

  expect(goes(request('OPTIONS', search, { preflightOf: 'POST' }))).toBe(true)
  expect(goes(request('OPTIONS', search, { preflightOf: 'post' }))).toBe(true)
  expect(goes(request('OPTIONS', orders, { preflightOf: 'GET' }))).toBe(true)
  expect(goes(request('OPTIONS', orders, { preflightOf: 'POST' }))).toBe(false)
  expect(goes(request('OPTIONS', orders, { preflightOf: 'POST', signingIn: true }))).toBe(true)
  expect(goes(request('OPTIONS', search, { preflightOf: 'DELETE' }))).toBe(false)
  expect(goes(request('OPTIONS', 'https://tracker.example.org/api/search', { preflightOf: 'GET' }))).toBe(
    false,
  )
  expect(
    goes(request('OPTIONS', 'https://cdn.example.net/app.js', { preflightOf: 'GET', script: true })),
  ).toBe(false)
  expect(goes(request('OPTIONS', search))).toBe(false)
})

test("a sync's records keep what their credential-named columns hold; only the session's own values are masked", () => {
  const cookie = 'c00kie-5e55i0n-value'
  const page = {
    items: [
      { session_date: '2026-11-01', token_count: 12, auth_method: 'sso', note: `signed in with ${cookie}` },
    ],
    next: null,
  }

  expect(maskedBySession(page, [cookie])).toEqual({
    items: [{ session_date: '2026-11-01', token_count: 12, auth_method: 'sso', note: 'signed in with ***' }],
    next: null,
  })
})
