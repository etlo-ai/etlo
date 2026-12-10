import { describe, expect, test } from 'bun:test'
import type { DashboardFilter } from '../../shared/types.ts'
import { lintDashboard } from './index.ts'
import { checkBareFilterPlaceholder } from './widget-rules.ts'

const filters: DashboardFilter[] = [
  { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
  { id: 'stage', label: 'Stage', type: 'select', options: ['open', 'won'] },
  { id: 'customer', label: 'Customer', type: 'text' },
  { id: 'min', label: 'Min', type: 'number', default: 10 },
  { id: 'grain', label: 'Grain', type: 'grain', default: 'day' },
]

describe('checkBareFilterPlaceholder', () => {
  test('nudges bare = {{id}} and IN {{id}} toward {{id: col}} without false positives', () => {
    const inWarnings = checkBareFilterPlaceholder(
      'select count(*) as value from models.events where true [[and d.region in {{region}}]]',
      filters,
      'widget:bare_in',
    )
    expect(inWarnings).toHaveLength(1)
    expect(inWarnings[0]?.code).toBe('bare-filter-placeholder')
    expect(inWarnings[0]?.message).toContain('Exclude and blank filtering')
    expect(inWarnings[0]?.fix).toContain('{{region: d.region}}')

    const eqWarnings = checkBareFilterPlaceholder(
      'select count(*) as value from models.events where true [[and stage = {{stage}}]]',
      filters,
      'widget:bare_eq',
    )
    expect(eqWarnings).toHaveLength(1)
    expect(eqWarnings[0]?.message).toContain('Exclude and blank filtering')
    expect(eqWarnings[0]?.fix).toContain('{{stage: stage}}')

    const textWarnings = checkBareFilterPlaceholder(
      'select count(*) as value from models.events where true [[and customer = {{customer}}]]',
      filters,
      'widget:bare_text',
    )
    expect(textWarnings).toHaveLength(1)
    expect(textWarnings[0]?.message).toContain('operators and blank filtering')
    expect(textWarnings[0]?.message).not.toContain('Exclude')
    expect(textWarnings[0]?.fix).toContain('{{customer: customer}}')

    const numWarnings = checkBareFilterPlaceholder(
      'select count(*) as value from models.events where true [[and amount = {{min}}]]',
      filters,
      'widget:bare_num',
    )
    expect(numWarnings).toHaveLength(1)
    expect(numWarnings[0]?.message).toContain('operators and blank filtering')
    expect(numWarnings[0]?.message).not.toContain('Exclude')
    expect(numWarnings[0]?.fix).toContain('{{min: amount}}')

    const mixedWarnings = checkBareFilterPlaceholder(
      'select count(*) as value from models.events where stage = {{stage}} and customer = {{customer}}',
      filters,
      'widget:bare_mixed',
    )
    expect(mixedWarnings).toHaveLength(1)
    expect(mixedWarnings[0]?.message).toContain('Exclude, operators, and blank filtering')

    expect(
      checkBareFilterPlaceholder(
        'select count(*) from models.events where {{region: region}} and {{stage: stage}}',
        filters,
        'widget:bound',
      ),
    ).toEqual([])
    expect(
      checkBareFilterPlaceholder(
        'select count(*) from models.events where amount >= {{min}} [[and region not in {{region}}]]',
        filters,
        'widget:ops',
      ),
    ).toEqual([])
    expect(
      checkBareFilterPlaceholder('select {{grain}} as value from models.events', filters, 'widget:g'),
    ).toEqual([])
  })

  test('lintDashboard warns on bare filter placeholders inside linked select options SQL', async () => {
    const warnings = await lintDashboard(
      {
        catalog: async () => [],
        parseSqlAst: async () => ({ kind: 'parsed', statements: [] }),
        explainPlanJson: async () => null,
        timezone: async () => 'UTC',
        mask: async (texts) => texts,
      },
      {
        id: 'linked',
        title: 'Linked',
        filters: [
          { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['NA', 'EMEA'] },
          {
            id: 'country',
            label: 'Country',
            type: 'select',
            multiple: true,
            options: 'select distinct country from models.deals where true [[and region in {{region}}]]',
          },
        ],
        blocks: [],
      },
    )
    expect(warnings).toHaveLength(1)
    expect(warnings[0]?.code).toBe('bare-filter-placeholder')
    expect(warnings[0]?.where).toBe('filter:country')
    expect(warnings[0]?.fix).toContain('{{region: region}}')
  })
})
