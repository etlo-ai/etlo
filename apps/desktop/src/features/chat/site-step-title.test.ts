import { expect, test } from 'bun:test'
import { type SiteStepPart, siteStepTitle } from './site-step-title'

const finished = (tool: SiteStepPart['type'], input: unknown, output: unknown) =>
  ({ type: tool, toolCallId: 'c1', state: 'output-available', input, output }) as SiteStepPart

const running = (tool: SiteStepPart['type'], input: unknown) =>
  ({ type: tool, toolCallId: 'c1', state: 'input-available', input }) as SiteStepPart

test('each step says what the agent did on which page, by host and path', () => {
  const page = 'example.com/invoices'
  const opened = { page, hosts: ['example.com', 'api.example.com'] }
  expect(
    siteStepTitle(finished('tool-open_site', { url: 'https://example.com/invoices' }, opened), false),
  ).toBe('Opened example.com/invoices, staying on example.com, api.example.com')
  expect(siteStepTitle(running('tool-wait_for_sign_in', {}), true)).toBe('Waiting for you to sign in')
  expect(siteStepTitle(finished('tool-list_requests', {}, { page, total: 12 }), false)).toBe(
    'Read 12 requests on example.com/invoices',
  )
  expect(siteStepTitle(finished('tool-click_on_page', { selector: 'a[rel=next]' }, { page }), false)).toBe(
    'Clicked a[rel=next], now on example.com/invoices',
  )
  expect(siteStepTitle(finished('tool-scroll_page', {}, { page, atEnd: true }), false)).toBe(
    'Scrolled to the end of example.com/invoices',
  )
  expect(siteStepTitle(finished('tool-read_page', { selector: 'table' }, { page }), false)).toBe(
    'Read table on example.com/invoices',
  )
})

test("a step names a request or page without its query, which may carry a session, and never a tool's name", () => {
  const response = { page: 'example.com/', method: 'GET', url: 'https://example.com/api/items?sid=abc123' }
  const line = siteStepTitle(finished('tool-read_response', { request: 'r1' }, response), false)
  expect(line).toBe('Read the response to GET example.com/api/items')
  const opening = siteStepTitle(running('tool-go_to_page', { url: 'https://example.com/a?token=xyz' }), true)
  expect(opening).toBe('Going to example.com/a')
  expect(siteStepTitle(running('tool-read_response', { request: 'r1' }), true)).not.toContain('read_response')
})
