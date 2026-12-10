import { describe, expect, test } from 'bun:test'
import {
  dashboardEditorReducer,
  draftHeld,
  initialDashboardEditor,
  saveToast,
  shownStack,
  startDashboardEditor,
  type DashboardEditorEffect,
  type DashboardEditorEvent,
  type DashboardEditorState,
  type SaveAnswer,
} from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import { applyDraft, startDraft, withWidget, type DraftStack } from '~/features/dashboard-editor/draft/draft'
import { EngineError, type DashboardDef } from '~/lib/engine'
import { reducerTester } from '~/lib/reducer-tester'
import { assertDashboardEditorInvariants, reduceAndCheck } from '~/testing/reducer-invariants'

const saved: DashboardDef = {
  id: 'sales',
  title: 'Sales pipeline',
  blocks: [
    { id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value' },
    { id: 'intro', type: 'text', markdown: '## Intro' },
    { id: 'lost', type: 'kpi', title: 'Lost', sql: 'select 2 as value' },
  ],
  filters: [{ id: 'owner', label: 'Owner', type: 'select', options: ['Ada'] }],
}

const base = startDraft(saved)

const checkedDashboardEditorReducer = reduceAndCheck(dashboardEditorReducer, assertDashboardEditorInvariants)

function editor(state: DashboardEditorState = initialDashboardEditor) {
  return reducerTester(checkedDashboardEditorReducer, state)
}

const removed = (id: string): DashboardEditorEvent => ({ type: 'block-removed', base, id })
const titled = (title: string): Extract<DashboardEditorEvent, { type: 'edited' }> => ({
  type: 'edited',
  base,
  edit: { kind: 'widget', id: 'won', patch: { title } },
})
const blockIds = (stack: DraftStack | null) => stack?.current.blocks.map((block) => block.id)

const savedAnswer: SaveAnswer = {
  saved: true,
  dashboard: saved,
  commit: 'c1',
  head: 'h2',
  unresolved: [],
}
const refused = (widget?: string): SaveAnswer => ({
  saved: false,
  errors: [{ ...(widget ? { widget } : {}), error: 'Binder Error: column "amount" not found' }],
})

describe('a step on the draft stack', () => {
  test('watches the editor on start and forwards heard draft changes for fetching', () => {
    const initialEffects: DashboardEditorEffect[] = []
    const started = startDashboardEditor((effect) => void initialEffects.push(effect), null)
    assertDashboardEditorInvariants(started)
    expect(started).toBe(initialDashboardEditor)
    expect(initialEffects).toEqual([{ type: 'watch-editor' }])

    const change = {
      type: 'draft-changed' as const,
      dashboardId: 'sales',
      by: 'u1',
      turnId: 't1',
      blocks: ['won'],
      filters: [],
    }
    const run = editor().send({ type: 'draft-change-heard', change })
    expect(run.state()).toBe(initialDashboardEditor)
    expect(run.effects()).toEqual([{ type: 'fetch-agent-change', change }])
  })

  test('marks the draft sent, asks for it to be sent, and keeps the stack', () => {
    const run = editor().send(titled('Closed won'))
    expect(run.state().sent).toBe(true)
    expect(run.state().stack?.current.blocks[0]).toMatchObject({ title: 'Closed won' })
    expect(run.effects()).toEqual([
      { type: 'send-draft', definition: run.state().stack!.current },
      { type: 'keep-stack', stack: run.state().stack! },
    ])
  })

  test('starts from the base shown until the first change, and from its own stack after', () => {
    const kept = applyDraft(base, withWidget(saved, 'won', { title: 'Kept' }))
    const run = editor().send({ ...titled('First'), base: kept })
    expect(run.state().stack?.past).toHaveLength(2)
    run.send({ ...titled('Second'), base: startDraft(saved) })
    expect(run.state().stack?.past).toHaveLength(3)
    expect(shownStack(run.state(), base)).toBe(run.state().stack)
    expect(shownStack(initialDashboardEditor, base)).toBe(base)
  })

  test('folds changes that share a merge key into one step', () => {
    const typed = (title: string): DashboardEditorEvent => ({ ...titled(title), options: { merge: 'title' } })
    const run = editor().send(typed('C'), typed('Cl'), typed('Closed'))
    expect(run.state().stack?.past).toHaveLength(1)
  })

  test('does nothing before a draft is shown', () => {
    const run = editor().send({ ...titled('Closed won'), base: null }, { type: 'undo-pressed', base: null })
    expect(run.state()).toBe(initialDashboardEditor)
    expect(run.effects()).toEqual([])
  })

  test("a filter's new default asks for the filter's value to be cleared, and other changes to it don't", () => {
    const run = editor().send(
      { type: 'edited', base, edit: { kind: 'filter', id: 'owner', patch: { label: 'Rep' } } },
      { type: 'edited', base, edit: { kind: 'filter', id: 'owner', patch: { default: 'Ada' } } },
    )
    expect(run.effects().filter((effect) => effect.type === 'clear-filter-value')).toEqual([
      { type: 'clear-filter-value', filterId: 'owner' },
    ])
  })

  test('a whole definition, the layout, the text and the title each go on the stack', () => {
    const run = editor().send(
      { type: 'edited', base, edit: { kind: 'definition', definition: { ...saved, title: 'Whole' } } },
      { type: 'edited', base, edit: { kind: 'dashboard', patch: { title: 'Pipeline' } } },
      { type: 'edited', base, edit: { kind: 'text', id: 'intro', markdown: '## Hello' } },
      { type: 'edited', base, edit: { kind: 'layout', layout: [{ id: 'lost', width: 'full' }] } },
    )
    expect(run.state().stack?.past).toHaveLength(4)
    expect(run.state().stack?.current.title).toBe('Pipeline')
    expect(blockIds(run.state().stack)).toEqual(['lost', 'won', 'intro'])
  })
})

describe('the selection', () => {
  test('adding a block selects it, placed after the selected block', () => {
    const block = { id: 'new', type: 'text' as const, markdown: 'Hi' }
    const run = editor().send(
      { type: 'selected', selection: { kind: 'block', id: 'won' } },
      { type: 'block-added', base, block },
    )
    expect(blockIds(run.state().stack)).toEqual(['won', 'new', 'intro', 'lost'])
    expect(run.state().selection).toEqual({ kind: 'block', id: 'new' })
  })

  test('duplicating a block selects the copy', () => {
    const run = editor().send({ type: 'block-duplicated', base, id: 'won' })
    expect(blockIds(run.state().stack)).toEqual(['won', 'won_2', 'intro', 'lost'])
    expect(run.state().selection).toEqual({ kind: 'block', id: 'won_2' })
  })

  test('removing a block selects its neighbour, and the last one leaves the dashboard selected', () => {
    const run = editor().send(removed('intro'))
    expect(run.state().selection).toEqual({ kind: 'block', id: 'lost' })
    run.send(removed('won'), removed('lost'))
    expect(run.state().selection).toEqual({ kind: 'dashboard' })
  })

  test('a block that is not there changes nothing and sends nothing', () => {
    const run = editor().send({ type: 'block-duplicated', base, id: 'gone' })
    expect(run.state()).toBe(initialDashboardEditor)
    expect(run.effects()).toEqual([])
  })

  test('undo after a removed block selects it again, and redo lets go of it', () => {
    const run = editor().send(removed('won'), { type: 'selected', selection: { kind: 'dashboard' } })
    run.send({ type: 'undo-pressed', base })
    expect(run.state().selection).toEqual({ kind: 'block', id: 'won' })
    expect(blockIds(run.state().stack)).toEqual(['won', 'intro', 'lost'])
    run.send({ type: 'redo-pressed', base })
    expect(run.state().selection).toEqual({ kind: 'dashboard' })
    expect(run.effects().filter((effect) => effect.type === 'send-draft')).toHaveLength(3)
    expect(run.effects().filter((effect) => effect.type === 'keep-stack')).toHaveLength(3)
  })

  test('undo of a changed block selects it, and keeps a selected block that is still there', () => {
    const run = editor().send(titled('Closed won'), {
      type: 'selected',
      selection: { kind: 'filter', id: 'owner' },
    })
    run.send({ type: 'undo-pressed', base })
    expect(run.state().selection).toEqual({ kind: 'block', id: 'won' })
  })

  test('undo with nothing to undo changes nothing and sends nothing', () => {
    const run = editor().send({ type: 'undo-pressed', base }, { type: 'redo-pressed', base })
    expect(run.state()).toBe(initialDashboardEditor)
    expect(run.effects()).toEqual([])
  })
})

describe("an agent's edit", () => {
  const mark = { turnId: 't1', blocks: ['won'], filters: [] }
  const theirs = withWidget(saved, 'won', { title: 'By the agent' })

  test("goes on a stack with changes of the user's own and keeps them", () => {
    const run = editor().send(removed('lost'))
    const mine = run.state().stack!.current
    run.send({ type: 'agent-change-arrived', before: mine, dashboard: theirs, mark })
    expect(run.state().stack?.current).toBe(theirs)
    expect(run.state().stack?.agent).toEqual(mark)
    expect(run.state().stack?.past).toEqual([saved, mine])
    expect(run.state().sent).toBe(true)
  })

  test('before a change of the own starts the stack at the definition shown when it was heard', () => {
    const run = editor().send({ type: 'agent-change-arrived', before: saved, dashboard: theirs, mark })
    expect(run.state().stack?.past).toEqual([saved])
    expect(run.effects()).toEqual([{ type: 'keep-stack', stack: run.state().stack! }])
  })

  test('kept, it stays and loses its mark; undone, it goes and its block is selected', () => {
    const arrived: DashboardEditorEvent = {
      type: 'agent-change-arrived',
      before: saved,
      dashboard: theirs,
      mark,
    }
    const kept = editor().send(arrived, { type: 'agent-change-kept', base })
    expect(kept.state().stack?.current).toBe(theirs)
    expect(kept.state().stack?.agent).toBeUndefined()
    expect(kept.effects().map((effect) => effect.type)).toEqual(['keep-stack', 'keep-stack'])

    const undone = editor().send(arrived, { type: 'agent-change-undone', base })
    expect(undone.state().stack?.current).toBe(saved)
    expect(undone.state().selection).toEqual({ kind: 'block', id: 'won' })
    expect(undone.effects().filter((effect) => effect.type === 'send-draft')).toEqual([
      { type: 'send-draft', definition: saved },
    ])
  })

  test('undoing an agent change when there is none does nothing', () => {
    const run = editor().send(titled('Mine'), { type: 'agent-change-undone', base })
    expect(run.state().stack?.current.blocks[0]).toMatchObject({ title: 'Mine' })
  })
})

describe('the preview', () => {
  test('turns on and off and reports each to the column', () => {
    const run = editor().send({ type: 'preview-switched', on: true })
    expect(run.state().preview).toBe(true)
    run.send({ type: 'preview-switched', on: false })
    expect(run.state().preview).toBe(false)
    expect(run.effects()).toEqual([
      { type: 'report-preview', on: true },
      { type: 'report-preview', on: false },
    ])
  })
})

describe('Done and Discard', () => {
  const changed = () =>
    editor().send(
      titled('Closed won'),
      { type: 'selected', selection: { kind: 'block', id: 'won' } },
      { type: 'preview-switched', on: true },
    )

  test('Done asks for the draft to be saved; a save that goes through leaves', () => {
    const run = changed().send({ type: 'done-pressed' })
    expect(run.effects().at(-1)).toEqual({ type: 'save-draft' })
    run.send({ type: 'save-answered', answer: savedAnswer })
    expect(run.effects().at(-1)).toEqual({ type: 'leave' })
    expect(run.state().leaving).toBe(true)
  })

  test('Done with nothing held leaves', () => {
    const run = editor().send({ type: 'done-pressed' }, { type: 'save-answered', answer: null })
    expect(run.effects()).toEqual([{ type: 'save-draft' }, { type: 'leave' }])
  })

  test('a save refused for one widget selects it and stays', () => {
    const run = changed().send({ type: 'done-pressed' }, { type: 'save-answered', answer: refused('lost') })
    expect(run.state().selection).toEqual({ kind: 'block', id: 'lost' })
    expect(run.state().leaving).toBe(false)
    expect(run.effects().at(-1)).toEqual({ type: 'save-draft' })
  })

  test('a save refused for no widget keeps the selection', () => {
    const run = changed().send({ type: 'save-answered', answer: refused() })
    expect(run.state().selection).toEqual({ kind: 'block', id: 'won' })
  })

  test('Discard leaves once the draft is discarded', () => {
    const run = changed().send({ type: 'discard-pressed' })
    expect(run.effects().at(-1)).toEqual({ type: 'discard-draft' })
    run.send({ type: 'draft-discarded' })
    expect(run.effects().at(-1)).toEqual({ type: 'leave' })
  })

  test('while leaving, neither Done nor Discard starts again', () => {
    const run = changed().send(
      { type: 'draft-discarded' },
      { type: 'done-pressed' },
      { type: 'discard-pressed' },
    )
    expect(run.effects().at(-1)).toEqual({ type: 'leave' })
  })

  test('leaving puts everything back once the editor is no longer shown, and forgets the draft results', () => {
    const run = changed().send({ type: 'save-answered', answer: savedAnswer }, { type: 'editing-stopped' })
    expect(run.state()).toEqual(initialDashboardEditor)
    expect(run.effects().at(-1)).toEqual({ type: 'forget-draft-results' })
  })

  test('a save that answers after the window became too narrow puts everything back as it leaves', () => {
    const run = changed().send(
      { type: 'done-pressed' },
      { type: 'editing-stopped' },
      { type: 'save-answered', answer: savedAnswer },
      { type: 'editing-stopped' },
    )
    expect(run.state()).toEqual(initialDashboardEditor)
  })

  test('an editor that stops showing without leaving (a narrow window) keeps its edit', () => {
    const run = changed()
    const before = run.state()
    run.send({ type: 'editing-stopped' }, { type: 'editing-stopped' })
    expect(run.state()).toBe(before)
  })
})

describe('starting over', () => {
  test('puts everything back and reports it to the column', () => {
    const run = editor().send(
      removed('won'),
      { type: 'preview-switched', on: true },
      { type: 'started-over' },
    )
    expect(run.state()).toEqual(initialDashboardEditor)
    expect(run.effects().at(-1)).toEqual({ type: 'report-started-over' })
  })

  test('ignores edits, saves and agent changes while starting over so nothing is sent during the reload', () => {
    const run = editor().send(titled('Mine'), { type: 'start-over-pressed' })
    expect(run.state().startingOver).toBe(true)
    expect(run.effects().at(-1)).toEqual({ type: 'start-over' })

    const beforeEffects = run.effects().length
    run.send(
      titled('During reload'),
      { type: 'done-pressed' },
      { type: 'discard-pressed' },
      { type: 'start-over-pressed' },
    )
    expect(run.effects().length).toBe(beforeEffects)
    expect(run.state().stack?.current.blocks[0]).toMatchObject({ title: 'Mine' })

    run.send({ type: 'started-over' })
    expect(run.state()).toEqual(initialDashboardEditor)
    expect(run.effects().at(-1)).toEqual({ type: 'report-started-over' })
  })

  test('a failed start-over unlocks the editor again', () => {
    const run = editor().send(titled('Mine'), { type: 'start-over-pressed' }, { type: 'start-over-failed' })
    expect(run.state().startingOver).toBe(false)
    run.send(titled('After failure'))
    expect(run.state().stack?.current.blocks[0]).toMatchObject({ title: 'After failure' })
  })
})

test('a draft is held once one is sent, or when the engine had one when the edit opened', () => {
  expect(draftHeld(initialDashboardEditor, false)).toBe(false)
  expect(draftHeld(initialDashboardEditor, true)).toBe(true)
  expect(draftHeld(editor().send(titled('Changed')).state(), false)).toBe(true)
})

describe("a save's toast", () => {
  test('a save that goes through offers Undo', () => {
    expect(saveToast({ answer: savedAnswer })).toEqual({
      type: 'undo',
      message: 'Dashboard saved',
      warning: undefined,
      commit: 'c1',
      undone: 'Dashboard change undone',
    })
  })

  test('a save that leaves live values unresolved saves, offers Undo and says which', () => {
    const lost = {
      block: 'intro',
      liveValue: '{{lost.value}}',
      missing: 'No widget "lost" on this dashboard; its widgets are won',
      validNames: ['won'],
    }
    const toast = saveToast({
      answer: { ...savedAnswer, unresolved: [lost, { ...lost, liveValue: '{{lost.change}}' }] },
    })
    expect(toast).toMatchObject({
      type: 'undo',
      message: 'Dashboard saved',
      warning: '2 live values in Intro no longer resolve: {{lost.value}}, {{lost.change}}',
    })
  })

  test('nothing held to save says nothing', () => {
    expect(saveToast({ answer: null })).toBeUndefined()
  })

  test("a refused save says why, with the first widget's error", () => {
    expect(saveToast({ answer: refused('lost') })).toEqual({
      type: 'error',
      title: "Couldn't save the dashboard",
      description: 'Binder Error: column "amount" not found',
    })
  })

  test('a stale save stays until answered and offers to start again from theirs', () => {
    const error = new EngineError('stale', 409)
    expect(saveToast({ error, stale: true })).toEqual({
      type: 'error',
      title: 'Someone else saved this dashboard while you edited',
      description: 'Your changes are still here, but saving them would overwrite theirs.',
      timeout: 0,
      action: { label: 'Start again from theirs', does: 'start-over' },
    })
  })

  test('any other failure is reported as an error', () => {
    const error = new Error('engine down')
    expect(saveToast({ error, stale: false })).toEqual({ type: 'report', error, what: 'save the dashboard' })
  })
})

describe('withDashboard syncColors and seriesColors', () => {
  test('sets and clears syncColors and seriesColors through the editor reducer', () => {
    const run = editor()
    run.send({
      type: 'edited',
      base,
      edit: { kind: 'dashboard', patch: { syncColors: true, seriesColors: { Enterprise: 'chart-2' } } },
    })
    expect(run.state().stack?.current.syncColors).toBe(true)
    expect(run.state().stack?.current.seriesColors).toEqual({ Enterprise: 'chart-2' })

    const withColors = run.state()
    run.send({
      type: 'edited',
      base,
      edit: { kind: 'dashboard', patch: { syncColors: false, seriesColors: {} } },
    })
    expect(run.state().stack?.current).not.toHaveProperty('syncColors')
    expect(run.state().stack?.current).not.toHaveProperty('seriesColors')

    const unset = editor(withColors)
    unset.send({
      type: 'edited',
      base,
      edit: { kind: 'dashboard', patch: { syncColors: undefined, seriesColors: undefined } },
    })
    expect(unset.state().stack?.current).not.toHaveProperty('syncColors')
    expect(unset.state().stack?.current).not.toHaveProperty('seriesColors')
  })
})
