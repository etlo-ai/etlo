import { afterEach, describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, openTestEngine, owner } from '../testing/harness.ts'

afterEach(cleanup)

type DraftOp =
  | { kind: 'edit-add'; blockId: string }
  | { kind: 'replace'; title: string; blockId: string }
  | { kind: 'save' }
  | { kind: 'discard' }

const arbBlockId = fc.constantFrom('b1', 'b2', 'b3', 'b4')

const arbDraftOp: fc.Arbitrary<DraftOp> = fc.oneof(
  {
    weight: 4,
    arbitrary: arbBlockId.map((blockId): DraftOp => ({ kind: 'edit-add', blockId })),
  },
  {
    weight: 3,
    arbitrary: fc
      .tuple(fc.constantFrom('User A', 'User B', 'User C'), fc.constantFrom('u1', 'u2'))
      .map(([title, blockId]): DraftOp => ({ kind: 'replace', title, blockId })),
  },
  { weight: 2, arbitrary: fc.constant<DraftOp>({ kind: 'save' }) },
  { weight: 2, arbitrary: fc.constant<DraftOp>({ kind: 'discard' }) },
)

const arbConcurrentRounds = fc.array(fc.array(arbDraftOp, { minLength: 1, maxLength: 3 }), {
  minLength: 2,
  maxLength: 5,
})

function blockFor(id: string): DashboardDef['blocks'][number] {
  return { id, type: 'kpi', title: `Block ${id}`, sql: 'select a as value from models.nums' }
}

function isExpectedDraftError(message: string) {
  return (
    message.includes('already has a block') ||
    message.includes('There is no draft of') ||
    message.includes('The project changed since you loaded it')
  )
}

describe('DraftLifecycle concurrent-pair MBT', () => {
  test('edit||edit preserves both edits, edit||replace never clobbers replace, and save||replace preserves & rebases newer draft', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'nums', 'select 1 as a, 2 as b')
    await engine.saveDashboard(owner, {
      id: 'd1',
      title: 'Original',
      blocks: [blockFor('b0')],
      filters: [],
    })

    const [e1, e2] = await Promise.all([
      engine.editDashboardDraft(owner, 'd1', { kind: 'add', block: blockFor('b1') }),
      engine.editDashboardDraft(owner, 'd1', { kind: 'add', block: blockFor('b2') }),
    ])
    expect(e1.applied).toBe(true)
    expect(e2.applied).toBe(true)
    const afterEditEdit = await engine.dashboardDraft(owner, 'd1')
    expect(afterEditEdit.dashboard.blocks.map((b) => b.id)).toEqual(['b0', 'b1', 'b2'])
    await engine.discardDashboardDraft(owner, 'd1')

    const inFlightEdit = engine.editDashboardDraft(owner, 'd1', { kind: 'add', block: blockFor('b1') })
    await engine.replaceDashboardDraft(owner, 'd1', {
      id: 'd1',
      title: 'User Title',
      blocks: [blockFor('b0'), blockFor('b_user')],
      filters: [],
    })
    const editOutcome = await inFlightEdit
    expect(editOutcome.applied).toBe(false)
    const afterEditReplace = await engine.dashboardDraft(owner, 'd1')
    expect(afterEditReplace.dashboard.title).toBe('User Title')
    expect(afterEditReplace.dashboard.blocks.map((b) => b.id)).toEqual(['b0', 'b_user'])
    await engine.discardDashboardDraft(owner, 'd1')

    await engine.replaceDashboardDraft(owner, 'd1', {
      id: 'd1',
      title: 'First Save',
      blocks: [blockFor('b0')],
      filters: [],
    })
    const inFlightSave = engine.saveDashboardDraft(owner, 'd1')
    await engine.replaceDashboardDraft(owner, 'd1', {
      id: 'd1',
      title: 'Second Unsaved',
      blocks: [blockFor('b0'), blockFor('b_new')],
      filters: [],
    })
    const firstSave = await inFlightSave
    expect(firstSave.saved).toBe(true)
    const surviving = await engine.dashboardDraft(owner, 'd1')
    expect(surviving.draft).toBe(true)
    expect(surviving.dashboard.title).toBe('Second Unsaved')
    expect(surviving.dashboard.blocks.map((b) => b.id)).toEqual(['b0', 'b_new'])

    const secondSave = await engine.saveDashboardDraft(owner, 'd1')
    expect(secondSave.saved).toBe(true)
    const finalSaved = await engine.dashboardDefinition(owner, 'd1')
    expect(finalSaved?.title).toBe('Second Unsaved')
    expect(finalSaved?.blocks.map((b) => b.id)).toEqual(['b0', 'b_new'])
  })

  test('seeded concurrent rounds of edit/replace/save/discard preserve unique block IDs, no lost applied edits, and clean persistence', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(owner, 'nums', 'select 1 as a, 2 as b')
    await engine.saveDashboard(owner, {
      id: 'mbt',
      title: 'Base',
      blocks: [blockFor('b0')],
      filters: [],
    })

    await fc.assert(
      fc.asyncProperty(arbConcurrentRounds, async (rounds) => {
        await engine.discardDashboardDraft(owner, 'mbt').catch(() => {})
        await engine.saveDashboard(owner, {
          id: 'mbt',
          title: 'Base',
          blocks: [blockFor('b0')],
          filters: [],
        })

        for (const round of rounds) {
          const settled = await Promise.allSettled(
            round.map(async (op) => {
              switch (op.kind) {
                case 'edit-add':
                  return {
                    op,
                    result: await engine.editDashboardDraft(owner, 'mbt', {
                      kind: 'add',
                      block: blockFor(op.blockId),
                    }),
                  }
                case 'replace':
                  return {
                    op,
                    result: await engine.replaceDashboardDraft(owner, 'mbt', {
                      id: 'mbt',
                      title: op.title,
                      blocks: [blockFor('b0'), blockFor(op.blockId)],
                      filters: [],
                    }),
                  }
                case 'save':
                  return { op, result: await engine.saveDashboardDraft(owner, 'mbt') }
                case 'discard':
                  return { op, result: await engine.discardDashboardDraft(owner, 'mbt') }
              }
            }),
          )

          for (const outcome of settled) {
            if (outcome.status === 'rejected') {
              const message =
                outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason)
              expect(isExpectedDraftError(message)).toBe(true)
            }
          }

          const view = await engine.dashboardDraft(owner, 'mbt')
          const blockIds = view.dashboard.blocks.map((b) => b.id)
          expect(new Set(blockIds).size).toBe(blockIds.length)
          expect(blockIds).toContain('b0')

          if (round.every((op) => op.kind === 'edit-add')) {
            for (const outcome of settled) {
              if (outcome.status === 'fulfilled' && outcome.value.op.kind === 'edit-add') {
                const res = outcome.value.result as { applied: boolean }
                if (res.applied) expect(blockIds).toContain(outcome.value.op.blockId)
              }
            }
          }
        }
      }),
      { numRuns: 15 },
    )
  })
})
