import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

afterEach(cleanup)

describe('DuckDB query resource budgets', () => {
  test('repeat() cannot amplify RSS past memoryLimit or bypass queryTimeoutMs', async () => {
    const engine = await openTestEngine({
      duckdb: { memoryLimit: '64MB', queryTimeoutMs: 500 },
    })

    const rssBefore = process.memoryUsage.rss()
    await expect(
      engine.query(owner, "select repeat('a', 50000000) as big from range(5)", 10),
    ).rejects.toThrow('repeat() exceeds the 1 MiB output limit')
    const rssDeltaMb = (process.memoryUsage.rss() - rssBefore) / (1024 * 1024)
    expect(rssDeltaMb).toBeLessThan(64)

    const started = performance.now()
    await expect(engine.query(owner, "select length(repeat('a', 1000000000)) as n", 10)).rejects.toThrow(
      'repeat() exceeds the 1 MiB output limit',
    )
    expect(performance.now() - started).toBeLessThan(500)

    await expect(engine.query(owner, "select repeat(repeat('a', 2000), 2000) as n", 10)).rejects.toThrow(
      'repeat() exceeds the 1 MiB output limit',
    )
    await expect(engine.query(owner, "select lpad('a', 50000000, 'b') as n", 10)).rejects.toThrow(
      'lpad() exceeds the 1 MiB output limit',
    )
    await expect(engine.query(owner, "select rpad('a', 50000000, 'b') as n", 10)).rejects.toThrow(
      'rpad() exceeds the 1 MiB output limit',
    )
    await expect(engine.query(owner, "select bitstring('1', 100000000) as n", 10)).rejects.toThrow(
      'bitstring() exceeds the 1 MiB output limit',
    )
    await expect(engine.query(owner, 'select bar(50, 0, 100, 1000000) as n', 10)).rejects.toThrow(
      'bar() exceeds the 10000 character width limit',
    )

    expect(
      (await engine.query(owner, "select repeat('x', 500) as s, lpad('7', 4, '0') as p", 1)).rows,
    ).toEqual([{ s: 'x'.repeat(500), p: '0007' }])
  })

  test('result byte cap stops multi-row response amplification before materializing huge JS strings', async () => {
    const engine = await openTestEngine({
      duckdb: { memoryLimit: '16MB', queryTimeoutMs: 5_000 },
    })
    await expect(
      engine.query(owner, "select repeat('a', 500000) as chunk from range(10)", 20),
    ).rejects.toThrow(/Query result exceeded the .* size limit/)
  })
})
