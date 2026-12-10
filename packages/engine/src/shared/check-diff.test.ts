import { describe, expect, test } from 'bun:test'
import type { ModelCheck, ModelChecksSnapshot } from './model-checks.ts'
import { diffModelChecks, hasModelCheckChanges } from './check-diff.ts'

const uniqueId: ModelCheck = { id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }
const notNullAmount: ModelCheck = {
  id: 'not_null_amount',
  kind: 'not_null',
  columns: ['amount'],
  onFail: 'block',
}
const validStage: ModelCheck = {
  id: 'valid_stage',
  kind: 'accepted_values',
  column: 'stage',
  values: ['open', 'won'],
  onFail: 'warn',
}
const paritySql: ModelCheck = {
  id: 'parity',
  kind: 'sql',
  sql: 'select 1 from {{this}} where amount < 0',
  onFail: 'block',
}

function valid(model: string, checks: ModelCheck[]): ModelChecksSnapshot {
  return { model, sidecar: { kind: 'valid', checks } }
}

function none(model: string): ModelChecksSnapshot {
  return { model, sidecar: { kind: 'none' } }
}

function unreadable(model: string, problem = 'bad json'): ModelChecksSnapshot {
  return { model, sidecar: { kind: 'unreadable', problem } }
}

describe('diffModelChecks', () => {
  test('returns empty diff when checks are unchanged or only reordered', () => {
    const before = [valid('orders', [uniqueId, notNullAmount])]
    const after = [valid('orders', [notNullAmount, uniqueId])]

    const diff = diffModelChecks(before, after)
    expect(diff).toEqual({ added: [], removed: [], downgraded: [], edited: [] })
    expect(hasModelCheckChanges(diff)).toBe(false)
  })

  test('records checks added to a new or existing model', () => {
    const diff = diffModelChecks(
      [none('orders')],
      [valid('orders', [uniqueId]), valid('deals', [notNullAmount])],
    )

    expect(diff).toEqual({
      added: [
        {
          model: 'deals',
          id: 'not_null_amount',
          kind: 'not_null',
          onFail: 'block',
          summary: 'amount is never empty',
        },
        { model: 'orders', id: 'unique_id', kind: 'unique', onFail: 'block', summary: 'id is unique' },
      ],
      removed: [],
      downgraded: [],
      edited: [],
    })
    expect(hasModelCheckChanges(diff)).toBe(true)
  })

  test('records checks removed individually, by clearing a sidecar, or by deleting a model', () => {
    const diff = diffModelChecks(
      [
        valid('orders', [uniqueId, notNullAmount]),
        valid('deals', [validStage]),
        valid('legacy', [paritySql]),
      ],
      [valid('orders', [uniqueId]), none('deals')],
    )

    expect(diff).toEqual({
      added: [],
      removed: [
        {
          model: 'deals',
          id: 'valid_stage',
          kind: 'accepted_values',
          onFail: 'warn',
          summary: 'stage is one of 2 allowed values',
        },
        { model: 'legacy', id: 'parity', kind: 'sql', onFail: 'block', summary: 'parity (SQL)' },
        {
          model: 'orders',
          id: 'not_null_amount',
          kind: 'not_null',
          onFail: 'block',
          summary: 'amount is never empty',
        },
      ],
      downgraded: [],
      edited: [],
    })
  })

  test('records block to warn severity changes as downgraded even if the check definition also changed', () => {
    const diff = diffModelChecks(
      [valid('orders', [uniqueId, paritySql])],
      [
        valid('orders', [
          { ...uniqueId, onFail: 'warn' },
          { ...paritySql, sql: 'select 1 from {{this}} where amount < -10', onFail: 'warn' },
        ]),
      ],
    )

    expect(diff).toEqual({
      added: [],
      removed: [],
      downgraded: [
        {
          model: 'orders',
          id: 'unique_id',
          kind: 'unique',
          summary: 'id is unique',
          from: 'block',
          to: 'warn',
        },
        { model: 'orders', id: 'parity', kind: 'sql', summary: 'parity (SQL)', from: 'block', to: 'warn' },
      ],
      edited: [],
    })
  })

  test('records upgrades from warn to block and non-downgrading definition changes as edited', () => {
    const diff = diffModelChecks(
      [valid('orders', [uniqueId, validStage, paritySql])],
      [
        valid('orders', [
          { ...uniqueId, columns: ['id', 'tenant_id'] },
          { ...validStage, onFail: 'block' },
          { ...paritySql, sql: 'select 1 from {{this}} where amount <= 0' },
        ]),
      ],
    )

    expect(diff).toEqual({
      added: [],
      removed: [],
      downgraded: [],
      edited: [
        {
          model: 'orders',
          id: 'unique_id',
          kind: 'unique',
          onFail: 'block',
          summary: 'id and tenant_id are unique together',
        },
        {
          model: 'orders',
          id: 'valid_stage',
          kind: 'accepted_values',
          onFail: 'block',
          summary: 'stage is one of 2 allowed values',
        },
        { model: 'orders', id: 'parity', kind: 'sql', onFail: 'block', summary: 'parity (SQL)' },
      ],
    })
  })

  test('handles unreadable sidecars without crashing and never silently drops checks', () => {
    const brokenAfter = diffModelChecks([valid('orders', [uniqueId])], [unreadable('orders')])
    expect(brokenAfter.removed).toEqual([
      { model: 'orders', id: 'unique_id', kind: 'unique', onFail: 'block', summary: 'id is unique' },
    ])

    const fixedAfter = diffModelChecks([unreadable('orders')], [valid('orders', [uniqueId])])
    expect(fixedAfter.added).toEqual([
      { model: 'orders', id: 'unique_id', kind: 'unique', onFail: 'block', summary: 'id is unique' },
    ])

    const stillBroken = diffModelChecks([unreadable('orders')], [unreadable('orders', 'other error')])
    expect(hasModelCheckChanges(stillBroken)).toBe(false)
  })
})

describe('a check change in words', () => {
  test('a SQL check reads as its description, and a new description alone is an edit', () => {
    const described: ModelCheck = { ...paritySql, description: 'Amounts are never negative' }
    expect(diffModelChecks([none('orders')], [valid('orders', [described])]).added).toEqual([
      { model: 'orders', id: 'parity', kind: 'sql', onFail: 'block', summary: 'Amounts are never negative' },
    ])
    const reworded = { ...described, description: 'No refunds below zero' }
    expect(diffModelChecks([valid('orders', [described])], [valid('orders', [reworded])]).edited).toEqual([
      { model: 'orders', id: 'parity', kind: 'sql', onFail: 'block', summary: 'No refunds below zero' },
    ])
  })
})
