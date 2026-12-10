import { expect, test } from 'bun:test'
import type { DashboardFilter } from '~/lib/engine'
import { missingControls } from './missing-controls'

const filters: DashboardFilter[] = [
  { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
  { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'US'] },
]

test('missingControls reports quiet fixed-filter notes for partial ignoresFilters without offering addable prompts', () => {
  const fixedPeriod = missingControls({
    type: 'line',
    grainFilter: 'grain',
    ignoresFilters: ['period'],
    filters,
    breakdowns: [{ column: 'region' }],
    hasRows: true,
  })
  expect(fixedPeriod).toEqual([
    {
      control: 'filters',
      line: 'Period is fixed to its default on this widget.',
      addable: false,
    },
  ])

  const fixedMultiple = missingControls({
    type: 'line',
    grainFilter: null,
    ignoresFilters: ['period', 'region', 'grain'],
    filters,
    breakdowns: [{ column: 'region' }],
    hasRows: true,
  })
  expect(fixedMultiple).toEqual([
    {
      control: 'grain',
      line: 'Grain is fixed to its default on this widget.',
      addable: false,
    },
    {
      control: 'filters',
      line: 'Period and Region are fixed to their defaults on this widget.',
      addable: false,
    },
  ])
})
