import { describe, expect, test } from 'bun:test'
import type { QueryResult } from '../shared/types.ts'
import { compareResults } from './result-comparison.ts'

const double = (name: string) => ({ name, type: 'DOUBLE', kind: 'number' as const })
const bigint = (name: string) => ({ name, type: 'BIGINT', kind: 'number' as const })
const text = (name: string) => ({ name, type: 'VARCHAR', kind: 'string' as const })

function result(columns: QueryResult['columns'], rows: Record<string, unknown>[]): QueryResult {
  return { columns, rows }
}

describe('a one-row result', () => {
  test('is unchanged when every column holds the same value', () => {
    const kpi = result([double('value'), double('previous')], [{ value: 10.5, previous: 9 }])

    expect(compareResults(kpi, structuredClone(kpi))).toEqual([])
  })

  test('names old and new for each column that differs, and only those', () => {
    const before = result([double('value'), double('previous')], [{ value: 100, previous: 90 }])
    const after = result([double('value'), double('previous')], [{ value: 200, previous: 90 }])

    expect(compareResults(before, after)).toEqual([
      { kind: 'values', columns: [{ column: 'value', before: 100, after: 200 }] },
    ])
  })

  test('against several rows is compared as rows', () => {
    const before = result([double('value')], [{ value: 1 }])
    const after = result([double('value')], [{ value: 1 }, { value: 2 }])

    expect(compareResults(before, after)).toEqual([
      {
        kind: 'rows',
        rowsBefore: 1,
        rowsAfter: 2,
        onlyBefore: 0,
        onlyAfter: 1,
        differing: [{ side: 'after', row: { value: 2 } }],
      },
    ])
  })
})

describe('floating-point numbers', () => {
  test('that agree to 9 significant digits are equal', () => {
    const before = result([double('value')], [{ value: 0.1 + 0.2 }])
    const after = result([double('value')], [{ value: 0.3 }])

    expect(compareResults(before, after)).toEqual([])
  })

  test('that differ in the 9th significant digit are not', () => {
    const before = result([double('value')], [{ value: 1.23456789 }])
    const after = result([double('value')], [{ value: 1.23456788 }])

    expect(compareResults(before, after)).toEqual([
      { kind: 'values', columns: [{ column: 'value', before: 1.23456789, after: 1.23456788 }] },
    ])
  })

  test('agree to 9 significant digits within rows compared as a set', () => {
    const columns = [text('owner'), double('won')]
    const before = result(columns, [
      { owner: 'ana', won: 1_234_567.8912 },
      { owner: 'bo', won: 2 },
    ])
    const after = result(columns, [
      { owner: 'ana', won: 1_234_567.891 },
      { owner: 'bo', won: 2 },
    ])

    expect(compareResults(before, after)).toEqual([])
  })
})

test('every other type is compared exactly: integers that agree to 9 digits differ', () => {
  const before = result([bigint('value')], [{ value: 1_234_567_890 }])
  const after = result([bigint('value')], [{ value: 1_234_567_891 }])

  expect(compareResults(before, after)).toEqual([
    { kind: 'values', columns: [{ column: 'value', before: 1_234_567_890, after: 1_234_567_891 }] },
  ])
})

describe('a result of several rows', () => {
  const columns = [text('owner'), bigint('won')]

  test('counts the rows only in each, the rows compared as a set', () => {
    const before = result(columns, [
      { owner: 'ana', won: 5 },
      { owner: 'bo', won: 3 },
      { owner: 'cy', won: 1 },
    ])
    const after = result(columns, [
      { owner: 'ana', won: 5 },
      { owner: 'bo', won: 4 },
      { owner: 'cy', won: 1 },
      { owner: 'di', won: 2 },
    ])

    expect(compareResults(before, after)).toEqual([
      {
        kind: 'rows',
        rowsBefore: 3,
        rowsAfter: 4,
        onlyBefore: 1,
        onlyAfter: 2,
        differing: [
          { side: 'before', row: { owner: 'bo', won: 3 } },
          { side: 'after', row: { owner: 'bo', won: 4 } },
          { side: 'after', row: { owner: 'di', won: 2 } },
        ],
      },
    ])
  })

  test('counts a repeated row as often as it repeats', () => {
    const before = result(columns, [
      { owner: 'ana', won: 5 },
      { owner: 'ana', won: 5 },
    ])
    const after = result(columns, [{ owner: 'ana', won: 5 }])

    expect(compareResults(before, after)).toMatchObject([{ kind: 'rows', onlyBefore: 1, onlyAfter: 0 }])
  })

  test('keeps at most 3 of the differing rows, from either side', () => {
    const before = result(
      columns,
      ['a', 'b', 'c', 'd'].map((owner) => ({ owner, won: 1 })),
    )
    const after = result(
      columns,
      ['a', 'b', 'c', 'd'].map((owner) => ({ owner, won: 2 })),
    )

    const [change] = compareResults(before, after)

    expect(change).toMatchObject({ kind: 'rows', onlyBefore: 4, onlyAfter: 4 })
    expect(change?.kind === 'rows' ? change.differing : []).toHaveLength(3)
  })
})

describe('a change of order', () => {
  const columns = [text('owner'), bigint('won')]

  test('of the same rows is "same rows, different order", with no differing rows', () => {
    const before = result(columns, [
      { owner: 'ana', won: 5 },
      { owner: 'bo', won: 3 },
    ])
    const after = result(columns, [
      { owner: 'bo', won: 3 },
      { owner: 'ana', won: 5 },
    ])

    expect(compareResults(before, after)).toEqual([{ kind: 'order' }])
  })

  test('is not reported beside rows that differ', () => {
    const before = result(columns, [
      { owner: 'ana', won: 5 },
      { owner: 'bo', won: 3 },
    ])
    const after = result(columns, [
      { owner: 'bo', won: 4 },
      { owner: 'ana', won: 5 },
    ])

    expect(compareResults(before, after)).toMatchObject([{ kind: 'rows', onlyBefore: 1, onlyAfter: 1 }])
  })
})

describe('a change of columns', () => {
  test('names a column added, and compares the rows over the columns both results have', () => {
    const before = result([text('owner')], [{ owner: 'ana' }, { owner: 'bo' }])
    const after = result(
      [text('owner'), bigint('won')],
      [
        { owner: 'ana', won: 5 },
        { owner: 'bo', won: 3 },
      ],
    )

    expect(compareResults(before, after)).toEqual([
      { kind: 'columns', added: ['won'], removed: [], renamed: [] },
    ])
  })

  test('names a column removed', () => {
    const before = result([double('value'), double('previous')], [{ value: 10, previous: 9 }])
    const after = result([double('value')], [{ value: 10 }])

    expect(compareResults(before, after)).toEqual([
      { kind: 'columns', added: [], removed: ['previous'], renamed: [] },
    ])
  })

  test('reads a column gone and a column new at the same position holding the same values as one renamed column', () => {
    const before = result(
      [text('owner'), bigint('won')],
      [
        { owner: 'ana', won: 5 },
        { owner: 'bo', won: 3 },
      ],
    )
    const after = result(
      [text('owner'), bigint('deals_won')],
      [
        { owner: 'ana', deals_won: 5 },
        { owner: 'bo', deals_won: 3 },
      ],
    )

    expect(compareResults(before, after)).toEqual([
      { kind: 'columns', added: [], removed: [], renamed: [{ before: 'won', after: 'deals_won' }] },
    ])
  })

  test('reads a column gone and a column new holding other values as one removed and one added', () => {
    const before = result([text('owner'), bigint('won')], [{ owner: 'ana', won: 5 }])
    const after = result([text('owner'), bigint('lost')], [{ owner: 'ana', lost: 2 }])

    expect(compareResults(before, after)).toEqual([
      { kind: 'columns', added: ['lost'], removed: ['won'], renamed: [] },
    ])
  })
})

test('a widget can carry several kinds of change at once: a new column and differing rows', () => {
  const before = result([text('owner')], [{ owner: 'ana' }, { owner: 'bo' }])
  const after = result(
    [text('owner'), bigint('won')],
    [
      { owner: 'ana', won: 5 },
      { owner: 'cy', won: 1 },
    ],
  )

  expect(compareResults(before, after)).toEqual([
    { kind: 'columns', added: ['won'], removed: [], renamed: [] },
    {
      kind: 'rows',
      rowsBefore: 2,
      rowsAfter: 2,
      onlyBefore: 1,
      onlyAfter: 1,
      differing: [
        { side: 'before', row: { owner: 'bo' } },
        { side: 'after', row: { owner: 'cy', won: 1 } },
      ],
    },
  ])
})
