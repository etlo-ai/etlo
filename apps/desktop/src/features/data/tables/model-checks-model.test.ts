import { describe, expect, test } from 'bun:test'
import { checkFinding, modelProblem } from '~/features/data/tables/model-checks-model'
import type { ModelCheck, ModelCheckOutcome } from '~/lib/engine'

const healthy = { name: 'revenue', error: null, checkStatus: 'passing' as const, heldLive: false }

function failed(id: string, onFail: 'block' | 'warn', offendingCount: number): ModelCheckOutcome {
  return {
    id,
    kind: 'sql',
    onFail,
    status: 'failed',
    offendingCount,
    sampleRows: [],
    samplesHidden: false,
    durationMs: 1,
  }
}

describe("a model's problem, said once", () => {
  test('a healthy model has none', () => {
    expect(modelProblem(healthy, { sidecarError: null, checks: [], definitions: [] })).toBeNull()
  })

  test('a warning says in words what its check found', () => {
    const noLostDeals: ModelCheck = {
      id: 'no_lost_deals',
      kind: 'sql',
      sql: "select * from {{this}} where stage = 'lost'",
      description: 'Lost deals never appear in this model',
      onFail: 'warn',
    }
    const problem = modelProblem(
      { ...healthy, checkStatus: 'warning' },
      { sidecarError: null, checks: [failed('no_lost_deals', 'warn', 1)], definitions: [noLostDeals] },
    )
    expect(problem).toMatchObject({
      tone: 'warning',
      label: 'Warning',
      summary: '1 row breaks: Lost deals never appear in this model',
    })
  })

  test('a warning whose check has no definition at hand falls back to its id and count', () => {
    const problem = modelProblem(
      { ...healthy, checkStatus: 'warning' },
      { sidecarError: null, checks: [failed('has_rows', 'warn', 15)], definitions: [] },
    )
    expect(problem?.summary).toBe('has_rows: 15 offending rows')
  })

  test('a block counts the other failing checks and says the last passing build is served', () => {
    const problem = modelProblem(
      {
        ...healthy,
        checkStatus: 'blocked',
        heldLive: true,
        error: 'Model "revenue" failed blocking checks: …',
      },
      {
        sidecarError: null,
        checks: [failed('unique_id', 'block', 2), failed('not_null', 'block', 1), failed('w', 'warn', 3)],
        definitions: [{ id: 'unique_id', kind: 'unique', columns: ['id'], onFail: 'block' }],
      },
    )
    expect(problem).toMatchObject({
      tone: 'failed',
      label: 'Blocked',
      summary: '2 id values appear more than once, and 1 more · showing the last passing build',
    })
  })

  test("an unreadable checks file says so in short and keeps the parser's words for the tooltip", () => {
    const sidecarError = 'models/revenue.json is not a model checks file this version of Etlo reads: …'
    const problem = modelProblem(
      { ...healthy, checkStatus: 'blocked', error: sidecarError },
      { sidecarError, checks: [], definitions: [] },
    )
    expect(problem).toEqual({
      tone: 'failed',
      label: 'Blocked',
      summary: "Its checks file, models/revenue.json, can't be read",
      detail: sidecarError,
    })
  })

  test('a SQL failure reads as Failed, not as the passing checks of the build before it', () => {
    const problem = modelProblem(
      { ...healthy, error: 'Binder Error: column "amount" not found\nLINE 1: …' },
      { sidecarError: null, checks: [], definitions: [] },
    )
    expect(problem).toMatchObject({ label: 'Failed', summary: 'Binder Error: column "amount" not found' })
  })

  test('before the check details load, a warning still says something', () => {
    expect(modelProblem({ ...healthy, checkStatus: 'warning' }, undefined)?.summary).toBe(
      'A warning check found rows',
    )
  })
})

describe('a failing check, in words', () => {
  const found = (check: ModelCheck, count: number) =>
    checkFinding(failed(check.id, check.onFail, count), check)

  test('each kind says what is wrong with the rows', () => {
    expect(found({ id: 'k', kind: 'not_null', columns: ['amount', 'stage'], onFail: 'block' }, 3)).toBe(
      '3 rows have no amount or stage',
    )
    expect(
      found(
        { id: 'v', kind: 'accepted_values', column: 'stage', values: ['open', 'won'], onFail: 'warn' },
        1,
      ),
    ).toBe('1 row has a stage outside open, won')
    expect(found({ id: 'u', kind: 'unique', columns: ['month', 'team'], onFail: 'block' }, 1)).toBe(
      '1 month and team combination appears more than once',
    )
  })

  test('a SQL check written without a description is named by its id', () => {
    expect(
      found({ id: 'demo_no_lost_deals', kind: 'sql', sql: 'select 1 from {{this}}', onFail: 'warn' }, 1),
    ).toBe('1 row breaks the demo_no_lost_deals check')
  })
})
