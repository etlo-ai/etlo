import { expect, test } from 'bun:test'
import { widgetFilterHighlight } from './filter-hover-store'

test('widgetFilterHighlight dims hovered filters that a widget ignores and highlights non-ignored ones', () => {
  expect(widgetFilterHighlight(null, { ignoresFilters: ['period'] }, { filters: ['region'] })).toBe('none')
  expect(widgetFilterHighlight('period', { ignoresFilters: true }, { filters: ['period'] })).toBe('dimmed')
  expect(
    widgetFilterHighlight('period', { ignoresFilters: ['period'] }, { filters: ['period', 'region'] }),
  ).toBe('dimmed')
  expect(widgetFilterHighlight('region', { ignoresFilters: ['period'] }, { filters: ['region'] })).toBe(
    'highlighted',
  )
  expect(widgetFilterHighlight('plan', { ignoresFilters: ['period'] }, { filters: ['region'] })).toBe(
    'dimmed',
  )
})
