import { describe, expect, test } from 'bun:test'
import { redact } from '@etlo/connector-sdk'
import { inlineMaskedParams, inlineParams } from './query-params.ts'

describe('inlineParams', () => {
  test('inlines string, number, and boolean parameters outside literals and comments', () => {
    expect(
      inlineParams('SELECT $p1, $p2, $p3, \'in $p1\', "col$p1" -- $p1\nWHERE x = $p1', {
        p1: "O'Brien",
        p2: 42,
        p3: true,
      }),
    ).toBe("SELECT 'O''Brien', 42, TRUE, 'in $p1', \"col$p1\" -- $p1\nWHERE x = 'O''Brien'")
  })

  test('skips DuckDB dollar-quoted strings (untagged, tagged, and param-shaped tags)', () => {
    expect(inlineParams('SELECT $$hello $p1$$ WHERE x = $p1', { p1: 'val' })).toBe(
      "SELECT $$hello $p1$$ WHERE x = 'val'",
    )
    expect(inlineParams('SELECT $tag$hello $p1$tag$ WHERE x = $p1', { p1: 'val' })).toBe(
      "SELECT $tag$hello $p1$tag$ WHERE x = 'val'",
    )
    expect(inlineParams('SELECT $p1$not a param $p1$p1$ WHERE x = $p1', { p1: 'val' })).toBe(
      "SELECT $p1$not a param $p1$p1$ WHERE x = 'val'",
    )
    expect(inlineParams('SELECT $$unterminated $p1', { p1: 'val' })).toBe('SELECT $$unterminated $p1')
  })

  test('skips DuckDB E-strings with backslash escapes without breaking subsequent parameters', () => {
    expect(inlineParams("SELECT E'it\\'s $p1' WHERE x = $p1", { p1: 'val' })).toBe(
      "SELECT E'it\\'s $p1' WHERE x = 'val'",
    )
    expect(inlineParams("SELECT e'foo\\\\' || $p1", { p1: 'val' })).toBe("SELECT e'foo\\\\' || 'val'")
    expect(inlineParams("SELECT E'a''b $p1' WHERE x = $p1", { p1: 'val' })).toBe(
      "SELECT E'a''b $p1' WHERE x = 'val'",
    )
    expect(inlineParams("SELECT case'not_e\\' || $p1", { p1: 'val' })).toBe("SELECT case'not_e\\' || 'val'")
  })

  test('skips nested block comments', () => {
    expect(inlineParams('SELECT /* outer /* inner */ $p1 */ 1 WHERE x = $p1', { p1: 'val' })).toBe(
      "SELECT /* outer /* inner */ $p1 */ 1 WHERE x = 'val'",
    )
    expect(inlineParams('SELECT /* a /* b /* c */ $p1 */ $p1 */ $p1', { p1: 'val' })).toBe(
      "SELECT /* a /* b /* c */ $p1 */ $p1 */ 'val'",
    )
  })

  test('throws on missing or non-finite parameters', () => {
    expect(() => inlineParams('SELECT $p1', {})).toThrow('Parameter $p1 has no value')
    expect(() => inlineParams('SELECT $p1', { p1: Number.NaN })).toThrow('only text, numbers and booleans')
  })
})

describe('inlineMaskedParams', () => {
  test('masks LIKE-escaped secrets and etlo_mcp_ tokens in bound parameters', async () => {
    const secret = 'sk_live_999888777'
    const mask = async (texts: string[]) => texts.map((text) => redact(text, { key: secret }))
    const sql = await inlineMaskedParams(
      "SELECT * FROM t WHERE a ILIKE $p1 ESCAPE '\\' AND b ILIKE $p2 ESCAPE '\\'",
      { p1: '%sk\\_live\\_999888777%', p2: '%etlo\\_mcp\\_AbCdEfGh123456%' },
      mask,
    )
    expect(sql).toBe("SELECT * FROM t WHERE a ILIKE '%***%' ESCAPE '\\' AND b ILIKE '%***%' ESCAPE '\\'")
    expect(sql).not.toContain('999888777')
    expect(sql).not.toContain('AbCdEfGh123456')
  })
})
