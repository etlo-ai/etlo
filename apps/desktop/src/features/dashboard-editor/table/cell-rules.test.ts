import { describe, expect, test } from 'bun:test'
import { columnProblem, parseBound, ruleKind, withRuleKind } from './cell-rules'

describe('ruleKind', () => {
  test('reads a rule as below, above or between its bounds', () => {
    expect(ruleKind({ below: 0, tone: 'bad' })).toBe('below')
    expect(ruleKind({ above: 60, tone: 'warning' })).toBe('above')
    expect(ruleKind({ above: 30, below: 60, tone: 'warning' })).toBe('between')
  })
})

describe('withRuleKind', () => {
  test('keeps the bound and the tone when a rule turns from below to above', () => {
    expect(withRuleKind({ below: 60, tone: 'bad' }, 'above')).toEqual({ above: 60, tone: 'bad' })
  })

  test('opens a range from the bound up to one that matches values, never an empty one', () => {
    expect(withRuleKind({ above: 60, tone: 'warning' }, 'between')).toEqual({
      above: 60,
      below: 120,
      tone: 'warning',
    })
    expect(withRuleKind({ below: 0, tone: 'bad' }, 'between')).toEqual({ above: -1, below: 0, tone: 'bad' })
  })

  test('keeps the matching side of a range when it becomes one bound', () => {
    const range = { above: 30, below: 60, tone: 'good' as const }
    expect(withRuleKind(range, 'below')).toEqual({ below: 60, tone: 'good' })
    expect(withRuleKind(range, 'above')).toEqual({ above: 30, tone: 'good' })
  })
})

describe('parseBound', () => {
  test('takes a number as typed, and nothing on the way to one', () => {
    expect(parseBound('60')).toBe(60)
    expect(parseBound('-2.5')).toBe(-2.5)
    expect(parseBound('')).toBeNull()
    expect(parseBound('-')).toBeNull()
    expect(parseBound('abc')).toBeNull()
  })
})

describe('columnProblem', () => {
  const message =
    "columns.days_idle.rules[1] colors nothing: a value can't be above 90 and below 60; put the lower bound in above"

  test("finds the engine's message about a column, and the rule it names", () => {
    expect(columnProblem(message, 'days_idle')).toEqual({ message, rule: 1 })
    expect(columnProblem('columns.amount.style needs a numeric column', 'amount')).toEqual({
      message: 'columns.amount.style needs a numeric column',
      rule: undefined,
    })
  })

  test("is nothing for another column's problem, or none", () => {
    expect(columnProblem(message, 'days')).toBeNull()
    expect(columnProblem(undefined, 'days_idle')).toBeNull()
  })
})
