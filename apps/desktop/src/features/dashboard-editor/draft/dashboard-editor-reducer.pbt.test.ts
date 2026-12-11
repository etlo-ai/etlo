import { describe, expect, test } from 'bun:test'
import fc from 'fast-check'
import type { BlockDef, DashboardDef, DashboardFilter } from '~/lib/engine.ts'
import {
  dashboardEditorReducer,
  initialDashboardEditor,
  type DashboardEditorEffect,
  type DashboardEditorEvent,
  type DashboardEditorState,
  type SaveAnswer,
  type Selection as EditorSelection,
} from './dashboard-editor-reducer.ts'
import {
  applyAgentDraft,
  applyDraft,
  redoDraft,
  restoredStack,
  startDraft,
  storedStack,
  undoDraft,
  withBlockAdded,
  withBlockDuplicated,
  withFilter,
  withFilterMoved,
  withLayout,
  withoutFilter,
} from './draft.ts'

function deepFreeze<T>(obj: T): T {
  if (obj === null || typeof obj !== 'object' || Object.isFrozen(obj)) return obj
  Object.freeze(obj)
  for (const key of Object.keys(obj as Record<string, unknown>)) {
    deepFreeze((obj as Record<string, unknown>)[key])
  }
  return obj
}

const initialDash: DashboardDef = {
  id: 'sales',
  title: 'Sales',
  blocks: [
    { id: 'b1', type: 'kpi', title: 'Won', sql: 'select 1 as value' },
    { id: 'b2', type: 'text', markdown: '## Notes' },
    { id: 'b3', type: 'kpi', title: 'Lost', sql: 'select 2 as value', ignoresFilters: ['f1'] },
  ],
  filters: [
    { id: 'f1', label: 'Owner', type: 'select', options: ['Ada', 'Bob'] },
    { id: 'f2', label: 'Region', type: 'select', options: ['US', 'EU'] },
  ],
}

const baseStack = startDraft(initialDash)
const arbBlockId = fc.constantFrom('b1', 'b2', 'b3', 'b4', 'missing-block')
const arbFilterId = fc.constantFrom('f1', 'f2', 'missing-filter')
const arbNewBlock: fc.Arbitrary<BlockDef> = fc.oneof(
  fc.constantFrom('b4', 'b5', 'b6').map((id): BlockDef => ({ id, type: 'text', markdown: `Text ${id}` })),
  fc
    .constantFrom('b4', 'b5', 'b6')
    .map((id): BlockDef => ({ id, type: 'kpi', title: `KPI ${id}`, sql: 'select 1' })),
)

interface EditorReal {
  state: DashboardEditorState
  effects: DashboardEditorEffect[]
  nextBlockSeq: number
}

function assertEditorInvariants(state: DashboardEditorState) {
  if (!state.stack) return
  expect(state.stack.past.length).toBeLessThanOrEqual(100)
  const blockIds = new Set(state.stack.current.blocks.map((block) => block.id))
  expect(blockIds.size).toBe(state.stack.current.blocks.length)
  const filters = state.stack.current.filters ?? []
  const filterIds = new Set(filters.map((filter) => filter.id))
  expect(filterIds.size).toBe(filters.length)
}

function assertEditorStepPostconditions(
  prev: DashboardEditorState,
  event: DashboardEditorEvent,
  next: DashboardEditorState,
  effects: DashboardEditorEffect[],
) {
  const types = effects.map((effect) => effect.type)
  const canAct = !prev.leaving && !prev.startingOver

  switch (event.type) {
    case 'edited':
    case 'block-added':
    case 'block-duplicated':
    case 'block-removed':
    case 'undo-pressed':
    case 'redo-pressed':
    case 'agent-change-kept':
    case 'agent-change-undone': {
      const from = prev.stack ?? event.base
      if (prev.startingOver || !from) {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
        return
      }
      if (event.type === 'edited') {
        expect(next.sent).toBe(true)
        expect(types.slice(0, 2)).toEqual(['send-draft', 'keep-stack'])
        if (event.edit.kind === 'filter' && 'default' in event.edit.patch) {
          expect(effects).toContainEqual({ type: 'clear-filter-value', filterId: event.edit.id })
        } else {
          expect(types).toEqual(['send-draft', 'keep-stack'])
        }
      } else if (event.type === 'block-added') {
        expect(next.sent).toBe(true)
        expect(next.selection).toEqual({ kind: 'block', id: event.block.id })
        expect(types).toEqual(['send-draft', 'keep-stack'])
      } else if (event.type === 'agent-change-kept') {
        expect(next.stack?.agent).toBeUndefined()
        expect(types).toEqual(['keep-stack'])
      } else if (event.type === 'agent-change-undone') {
        if (!from.agent) {
          expect(next).toBe(prev)
          expect(effects).toEqual([])
        } else {
          expect(types).toEqual(['send-draft', 'keep-stack'])
        }
      } else if (next !== prev) {
        expect(next.sent).toBe(true)
        expect(types).toEqual(['send-draft', 'keep-stack'])
      } else {
        expect(effects).toEqual([])
      }
      return
    }
    case 'draft-change-heard':
      expect(next).toBe(prev)
      expect(effects).toEqual(prev.startingOver ? [] : [{ type: 'fetch-agent-change', change: event.change }])
      return
    case 'agent-change-arrived':
      if (prev.startingOver) {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      } else {
        expect(next.sent).toBe(true)
        expect(next.stack?.agent?.turnId).toBe(event.mark.turnId)
        expect(types).toEqual(['keep-stack'])
      }
      return
    case 'selected':
      expect(next.selection).toEqual(event.selection)
      expect(effects).toEqual([])
      return
    case 'preview-switched':
      expect(next.preview).toBe(event.on)
      expect(effects).toEqual([{ type: 'report-preview', on: event.on }])
      return
    case 'done-pressed':
      expect(next).toBe(prev)
      expect(effects).toEqual(canAct ? [{ type: 'save-draft' }] : [])
      return
    case 'discard-pressed':
      expect(next).toBe(prev)
      expect(effects).toEqual(canAct ? [{ type: 'discard-draft' }] : [])
      return
    case 'save-answered':
      if (event.answer === null || event.answer.saved) {
        expect(next.leaving).toBe(true)
        expect(effects).toEqual([{ type: 'leave' }])
      } else {
        const widget = event.answer.errors[0]?.widget
        expect(next.leaving).toBe(prev.leaving)
        expect(next.selection).toEqual(widget ? { kind: 'block', id: widget } : prev.selection)
        expect(effects).toEqual([])
      }
      return
    case 'draft-discarded':
      expect(next.leaving).toBe(true)
      expect(effects).toEqual([{ type: 'leave' }])
      return
    case 'start-over-pressed':
      if (!canAct) {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      } else {
        expect(next.startingOver).toBe(true)
        expect(effects).toEqual([{ type: 'start-over' }])
      }
      return
    case 'started-over':
      expect(next).toEqual({ ...initialDashboardEditor, leaving: prev.leaving })
      expect(effects).toEqual([{ type: 'report-started-over' }])
      return
    case 'start-over-failed':
      expect(next.startingOver).toBe(false)
      expect(effects).toEqual([])
      return
    case 'editing-stopped':
      if (!prev.leaving) {
        expect(next).toBe(prev)
        expect(effects).toEqual([])
      } else {
        expect(next).toBe(initialDashboardEditor)
        expect(effects).toEqual([{ type: 'forget-draft-results' }])
      }
      return
  }
}

function makeEditorCommands(): fc.Arbitrary<fc.Command<object, EditorReal>>[] {
  const dispatch = (real: EditorReal, event: DashboardEditorEvent) => {
    const prev = deepFreeze(structuredClone(real.state))
    const stepEffects: DashboardEditorEffect[] = []
    const next = dashboardEditorReducer(prev, event, (effect) => stepEffects.push(effect))
    real.state = next
    real.effects.push(...stepEffects)
    assertEditorInvariants(next)
    assertEditorStepPostconditions(prev, event, next, stepEffects)
  }

  const pickBlockId = (real: EditorReal, idx: number) => {
    const stack = real.state.stack ?? baseStack
    if (stack.current.blocks.length === 0) return 'b1'
    return stack.current.blocks[idx % stack.current.blocks.length]!.id
  }

  return [
    fc
      .record({
        idx: fc.nat(8),
        title: fc.constantFrom('New Title', 'Updated', 'A'),
        merge: fc.option(fc.constantFrom('title', 'desc'), { nil: undefined }),
        hasBase: fc.boolean(),
      })
      .map(({ idx, title, merge, hasBase }) => ({
        check: () => true,
        run: (_m: object, r: EditorReal) =>
          dispatch(r, {
            type: 'edited',
            base: hasBase ? baseStack : null,
            edit: { kind: 'widget', id: pickBlockId(r, idx), patch: { title } },
            options: merge ? { merge } : undefined,
          }),
        toString: () => `edited(widget, ${idx})`,
      })),
    fc.record({ filterId: arbFilterId, setDefault: fc.boolean() }).map(({ filterId, setDefault }) => ({
      check: () => true,
      run: (_m: object, r: EditorReal) => {
        const patch: Partial<DashboardFilter> = setDefault ? { default: 'Ada' } : { label: 'Rep' }
        dispatch(r, { type: 'edited', base: baseStack, edit: { kind: 'filter', id: filterId, patch } })
      },
      toString: () => `edited(filter=${filterId})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) =>
        dispatch(r, {
          type: 'block-added',
          base: baseStack,
          block: { id: `added_${r.nextBlockSeq++}`, type: 'text', markdown: 'Added' },
        }),
      toString: () => 'block-added()',
    }),
    fc.nat(8).map((idx) => ({
      check: () => true,
      run: (_m: object, r: EditorReal) =>
        dispatch(r, { type: 'block-duplicated', base: baseStack, id: pickBlockId(r, idx) }),
      toString: () => `block-duplicated(${idx})`,
    })),
    fc.nat(8).map((idx) => ({
      check: () => true,
      run: (_m: object, r: EditorReal) =>
        dispatch(r, { type: 'block-removed', base: baseStack, id: pickBlockId(r, idx) }),
      toString: () => `block-removed(${idx})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'undo-pressed', base: baseStack }),
      toString: () => 'undo-pressed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'redo-pressed', base: baseStack }),
      toString: () => 'redo-pressed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'agent-change-kept', base: baseStack }),
      toString: () => 'agent-change-kept()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'agent-change-undone', base: baseStack }),
      toString: () => 'agent-change-undone()',
    }),
    fc.constantFrom('t1', 't2').map((turnId) => ({
      check: () => true,
      run: (_m: object, r: EditorReal) =>
        dispatch(r, {
          type: 'draft-change-heard',
          change: {
            type: 'draft-changed',
            dashboardId: 'sales',
            by: 'agent',
            turnId,
            blocks: ['b1'],
            filters: [],
          },
        }),
      toString: () => `draft-change-heard(${turnId})`,
    })),
    fc.constantFrom('t1', 't2').map((turnId) => ({
      check: () => true,
      run: (_m: object, r: EditorReal) => {
        const before = (r.state.stack ?? baseStack).current
        dispatch(r, {
          type: 'agent-change-arrived',
          before,
          dashboard: { ...before, title: `Agent ${turnId}` },
          mark: { turnId, blocks: ['b1'], filters: [] },
        })
      },
      toString: () => `agent-change-arrived(${turnId})`,
    })),
    fc
      .oneof(
        fc.constant<EditorSelection>({ kind: 'dashboard' }),
        arbBlockId.map((id): EditorSelection => ({ kind: 'block', id })),
        arbFilterId.map((id): EditorSelection => ({ kind: 'filter', id })),
      )
      .map((selection) => ({
        check: () => true,
        run: (_m: object, r: EditorReal) => dispatch(r, { type: 'selected', selection }),
        toString: () => `selected(${selection.kind})`,
      })),
    fc.boolean().map((on) => ({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'preview-switched', on }),
      toString: () => `preview-switched(${on})`,
    })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'done-pressed' }),
      toString: () => 'done-pressed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'discard-pressed' }),
      toString: () => 'discard-pressed()',
    }),
    fc
      .constantFrom<SaveAnswer | null>(
        null,
        { saved: true, dashboard: initialDash, commit: 'c1', head: 'h1', unresolved: [] },
        { saved: false, errors: [{ widget: 'b1', error: 'err' }] },
        { saved: false, errors: [{ widget: '', error: 'err' }] },
      )
      .map((answer) => ({
        check: () => true,
        run: (_m: object, r: EditorReal) => dispatch(r, { type: 'save-answered', answer }),
        toString: () => 'save-answered()',
      })),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'draft-discarded' }),
      toString: () => 'draft-discarded()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'start-over-pressed' }),
      toString: () => 'start-over-pressed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'started-over' }),
      toString: () => 'started-over()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'start-over-failed' }),
      toString: () => 'start-over-failed()',
    }),
    fc.constant({
      check: () => true,
      run: (_m: object, r: EditorReal) => dispatch(r, { type: 'editing-stopped' }),
      toString: () => 'editing-stopped()',
    }),
  ]
}

describe('dashboard-editor-reducer and draft stack PBT', () => {
  test('stateful command sequences preserve immutability and transition postconditions', () => {
    fc.assert(
      fc.property(fc.commands(makeEditorCommands(), { maxCommands: 30 }), (cmds) => {
        fc.modelRun(
          () => ({
            model: {},
            real: { state: initialDashboardEditor, effects: [], nextBlockSeq: 10 },
          }),
          cmds,
        )
      }),
      { numRuns: 150 },
    )
  })

  test('undo/redo invert edits, respect MAX_STEPS, and round-trip through storedStack/restoredStack', () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            title: fc.string({ maxLength: 10 }),
            merge: fc.option(fc.constantFrom('a', 'b'), { nil: undefined }),
          }),
          { minLength: 1, maxLength: 110 },
        ),
        (edits) => {
          let stack = startDraft(initialDash)
          for (const edit of edits) {
            const prev = deepFreeze(structuredClone(stack))
            stack = applyDraft(
              prev,
              { ...prev.current, title: edit.title },
              edit.merge ? { merge: edit.merge } : {},
            )
            expect(stack.past.length).toBeLessThanOrEqual(100)
            expect(stack.future).toHaveLength(0)
          }
          const tip = stack.current
          const steps = stack.past.length
          for (let i = 0; i < steps; i++) stack = undoDraft(stack)
          expect(stack.past).toHaveLength(0)
          expect(stack.future).toHaveLength(steps)
          for (let i = 0; i < steps; i++) stack = redoDraft(stack)
          expect(stack.current).toEqual(tip)

          const roundTripped = restoredStack(storedStack(stack), stack.current)
          expect(roundTripped).toBeDefined()
          expect(roundTripped?.past.length).toBe(stack.past.length)
          expect(roundTripped?.future.length).toBe(stack.future.length)
        },
      ),
      { numRuns: 80 },
    )
  })

  test('restoredStack handles arbitrary non-null JSON objects and invalid strings without throwing', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string().filter((s) => s.trim() !== 'null'),
          fc.constantFrom('{}', '{"past":[],"future":[]}', '{"past":1}', '[]', '123', '"str"'),
        ),
        (stored) => {
          const result = restoredStack(stored, initialDash)
          if (result !== undefined) {
            expect(Array.isArray(result.past)).toBe(true)
            expect(Array.isArray(result.future)).toBe(true)
          }
        },
      ),
      { numRuns: 200 },
    )
  })

  test.failing('restoredStack does not throw on stored "null" JSON payload', () => {
    expect(restoredStack('null', initialDash)).toBeUndefined()
  })

  test('draft block and filter helpers preserve uniqueness and referential invariants', () => {
    fc.assert(
      fc.property(
        arbNewBlock,
        fc.array(fc.record({ id: arbBlockId, width: fc.constantFrom<'full' | 'half'>('full', 'half') }), {
          maxLength: 6,
        }),
        arbFilterId,
        fc.constantFrom<-1 | 1>(-1, 1),
        (newBlock, layout, filterId, direction) => {
          const d0 = deepFreeze(structuredClone(initialDash))
          const d1 = withBlockAdded(d0, newBlock)
          expect(d1.blocks.length).toBe(d0.blocks.length + 1)

          const dup = withBlockDuplicated(d1, newBlock.id)
          expect(new Set(dup.definition.blocks.map((b) => b.id)).size).toBe(dup.definition.blocks.length)

          const laid = withLayout(dup.definition, layout)
          expect(laid.blocks.length).toBe(dup.definition.blocks.length)

          const noFilter = withoutFilter(laid, filterId)
          expect(noFilter.filters?.some((f) => f.id === filterId)).toBeFalsy()
          for (const block of noFilter.blocks) {
            if (block.type !== 'text' && Array.isArray(block.ignoresFilters)) {
              expect(block.ignoresFilters.includes(filterId)).toBe(false)
            }
          }

          const moved = withFilterMoved(d0, filterId, direction)
          expect(moved.filters?.length ?? 0).toBe(d0.filters?.length ?? 0)
          expect(
            withFilter({ id: 'x', title: 'X', blocks: [] }, 'f1', { label: 'L' }).filters,
          ).toBeUndefined()

          const s0 = startDraft(d0)
          const s1 = applyAgentDraft(s0, d1, { turnId: 't1', blocks: ['b1'], filters: [] })
          const s2 = applyAgentDraft(s1, dup.definition, { turnId: 't1', blocks: ['b2'], filters: ['f1'] })
          expect(s2.past).toHaveLength(1)
        },
      ),
      { numRuns: 150 },
    )
  })

  test.failing('leaving=true blocks draft-mutating edits from emitting send-draft', () => {
    const effects: DashboardEditorEffect[] = []
    const exec = (effect: DashboardEditorEffect) => void effects.push(effect)
    const leavingState = dashboardEditorReducer(
      initialDashboardEditor,
      {
        type: 'save-answered',
        answer: { saved: true, dashboard: initialDash, commit: 'c1', head: 'h1', unresolved: [] },
      },
      exec,
    )
    effects.length = 0
    dashboardEditorReducer(
      leavingState,
      { type: 'edited', base: baseStack, edit: { kind: 'dashboard', patch: { title: 'After save' } } },
      exec,
    )
    expect(effects).toEqual([])
  })

  test.failing('startingOver=true ignores stale save-answered events', () => {
    const effects: DashboardEditorEffect[] = []
    const exec = (effect: DashboardEditorEffect) => void effects.push(effect)
    const startingState = dashboardEditorReducer(initialDashboardEditor, { type: 'start-over-pressed' }, exec)
    effects.length = 0
    const next = dashboardEditorReducer(
      startingState,
      {
        type: 'save-answered',
        answer: { saved: true, dashboard: initialDash, commit: 'c1', head: 'h1', unresolved: [] },
      },
      exec,
    )
    expect(next.leaving).toBe(false)
  })
})
