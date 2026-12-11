import { describe, expect, test } from 'bun:test'
import { checkSlowJoinPlan } from './widget-rules.ts'

describe('slow-join-plan resolved cardinality', () => {
  test('stays silent on small literal UNION CROSS_PRODUCT and small unknown-cardinality models, warns on large', () => {
    const unionCross = JSON.stringify([
      {
        name: 'CROSS_PRODUCT',
        children: [
          { name: 'SEQ_SCAN', extra_info: { 'Estimated Cardinality': '100000' }, children: [] },
          {
            name: 'UNION',
            children: [
              { name: 'PROJECTION', children: [{ name: 'DUMMY_SCAN', children: [] }] },
              { name: 'PROJECTION', children: [{ name: 'DUMMY_SCAN', children: [] }] },
            ],
          },
        ],
      },
    ])
    expect(checkSlowJoinPlan(unionCross, [], 'models.bridge')).toEqual([])

    const unknownCardCross = JSON.stringify([
      {
        name: 'CROSS_PRODUCT',
        children: [
          { name: 'CTE_SCAN', extra_info: {}, children: [] },
          { name: 'CTE_SCAN', extra_info: {}, children: [] },
        ],
      },
    ])
    expect(checkSlowJoinPlan(unknownCardCross, [], 'models.small_grid', 552)).toEqual([])
    expect(checkSlowJoinPlan(unknownCardCross, [], 'models.big_grid', 100_000).map((w) => w.code)).toEqual([
      'slow-join-plan',
    ])
  })
})
