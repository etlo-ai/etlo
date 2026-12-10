import { describe, expect, test } from 'bun:test'
import { extractColumnExpression } from './column-expression.ts'

describe('extractColumnExpression', () => {
  test('extracts direct, aliased, and aggregate filter expressions', () => {
    const sql = `
      -- Monthly revenue model
      select
        date_trunc('month', local_time(closed_at))::date as month,
        coalesce(sum(amount) filter (where is_won), 0) as won_revenue,
        d.amount,
        o.name as owner
      from models.deals d
      left join demo.owner o on o.id = d.owner_id
    `
    expect(extractColumnExpression(sql, 'month')).toBe(
      "date_trunc('month', local_time(closed_at))::date as month",
    )
    expect(extractColumnExpression(sql, 'won_revenue')).toBe(
      'coalesce(sum(amount) filter (where is_won), 0) as won_revenue',
    )
    expect(extractColumnExpression(sql, 'amount')).toBe('d.amount')
    expect(extractColumnExpression(sql, 'OWNER')).toBe('o.name as owner')
    expect(extractColumnExpression(sql, 'missing')).toBeNull()
  })

  test('skips CTE inner selects and matches the outer select item', () => {
    const sql = `
      with scoped as (
        select id, amount * 2 as doubled
        from demo.deal
      )
      select distinct
        id,
        round(doubled, 2) as "Net Total"
      from scoped
    `
    expect(extractColumnExpression(sql, 'id')).toBe('id')
    expect(extractColumnExpression(sql, 'Net Total')).toBe('round(doubled, 2) as "Net Total"')
    expect(extractColumnExpression(sql, 'doubled')).toBeNull()
  })

  test('handles commas inside string literals, list brackets, and preserves spaces inside quotes', () => {
    const sql = `
      select /* keep formatting */
        concat(first_name, ', ', last_name) as full_name,
        [1, 2, 3] as numbers,
        'A  B' as spaced
      from demo.owner
    `
    expect(extractColumnExpression(sql, 'full_name')).toBe("concat(first_name, ', ', last_name) as full_name")
    expect(extractColumnExpression(sql, 'numbers')).toBe('[1, 2, 3] as numbers')
    expect(extractColumnExpression(sql, 'spaced')).toBe("'A  B' as spaced")
  })
})
