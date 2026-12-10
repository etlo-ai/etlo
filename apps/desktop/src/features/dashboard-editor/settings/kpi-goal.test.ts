import { describe, expect, test } from 'bun:test'
import { parseGoal, queryGoal } from './kpi-goal'

describe('parseGoal', () => {
  test('reads a positive number, an empty field as no goal', () => {
    expect(parseGoal('2500000')).toEqual({ goal: 2_500_000 })
    expect(parseGoal(' 0.5 ')).toEqual({ goal: 0.5 })
    expect(parseGoal('')).toEqual({ goal: undefined })
  })

  test('refuses what the engine would, a goal being a positive number to work towards', () => {
    expect(parseGoal('0')).toBeNull()
    expect(parseGoal('-3')).toBeNull()
    expect(parseGoal('1e')).toBeNull()
    expect(parseGoal('abc')).toBeNull()
  })
})

describe('queryGoal', () => {
  const columns = [
    { name: 'value', type: 'DOUBLE', kind: 'number' as const },
    { name: 'goal', type: 'DOUBLE', kind: 'number' as const },
  ]

  test("is the goal column's value in the last row, the one the number is measured against", () => {
    const result = {
      columns,
      rows: [
        { value: 1, goal: 10 },
        { value: 2, goal: 20 },
      ],
    }
    expect(queryGoal(result)).toEqual({ value: 20 })
  })

  test("is the column with no value when the last row's is empty, as the widget's goal stands in then", () => {
    expect(queryGoal({ columns, rows: [{ value: 2, goal: null }] })).toEqual({ value: null })
  })

  test('is null for a query without a goal column, or with no result yet', () => {
    expect(queryGoal({ columns: columns.slice(0, 1), rows: [{ value: 2 }] })).toBeNull()
    expect(queryGoal(null)).toBeNull()
  })
})
