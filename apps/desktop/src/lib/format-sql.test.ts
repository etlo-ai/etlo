import { describe, expect, test } from 'bun:test'
import { formatWidgetSql } from '~/lib/format-sql'

const essence = (sql: string) => sql.replace(/\s+/g, '').toLowerCase()

describe('formatWidgetSql', () => {
  test('lays a one-line widget query out by clause, keeping its placeholders and optional blocks', () => {
    const sql = 'select sum(amount) as value from models.deals where not is_closed [[and owner in {{owner}}]]'
    const formatted = formatWidgetSql(sql)
    expect(formatted.split('\n').length).toBeGreaterThan(2)
    expect(formatted).toContain('[[and owner in {{owner}}]]')
    expect(essence(formatted)).toBe(essence(sql))
  })

  test('keeps placeholders with a column, in filters and functions', () => {
    const sql =
      'select coalesce(sum(amount) filter (where {{period: closed_at}}), 0) as value, {{grain: created_at}} as week from models.deals where is_won [[and owner in {{owner}}]] group by 2'
    const formatted = formatWidgetSql(sql)
    expect(formatted).toContain('filter (where {{period: closed_at}})')
    expect(formatted.split('\n').map((line) => line.trim())).toContain('[[and owner in {{owner}}]]')
    expect(formatted).not.toMatch(/[ \t]$/m)
    expect(formatted).toContain('{{grain: created_at}}')
    expect(formatted).toContain('[[and owner in {{owner}}]]')
    expect(essence(formatted)).toBe(essence(sql))
  })

  test('gives SQL it cannot lay out safely back as written', () => {
    const sql = 'select 1 from t where [[ and broken {{x'
    expect(formatWidgetSql(sql)).toBe(sql)
  })
})
