import { describe, expect, test } from 'bun:test'
import type { DashboardDef, WidgetDef } from '~/lib/engine'
import {
  applyAgentDraft,
  applyDraft,
  blockBroughtBack,
  canRedo,
  canUndo,
  keepAgent,
  redoDraft,
  restoredStack,
  startDraft,
  storedStack,
  textBlock,
  undoAgent,
  undoDraft,
  withBlockAdded,
  withBlockDuplicated,
  withDashboard,
  withFilter,
  withFilterMoved,
  withLayout,
  withoutBlock,
  withoutFilter,
  withText,
  withWidget,
  withWidth,
} from './draft'

const saved: DashboardDef = {
  id: 'sales',
  title: 'Sales pipeline',
  blocks: [
    { id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value' },
    { id: 'intro', type: 'text', markdown: '## Intro' },
  ],
}

const titled = (title: string) => withWidget(saved, 'won', { title })

describe('the draft stack', () => {
  test('starts at the saved definition with nothing to undo or redo', () => {
    const stack = startDraft(saved)
    expect(stack.current).toBe(saved)
    expect(canUndo(stack)).toBe(false)
    expect(canRedo(stack)).toBe(false)
  })

  test('an applied change is current, and undo goes back to the definition before it', () => {
    const changed = applyDraft(startDraft(saved), titled('Closed won'))
    expect(changed.current.blocks[0]).toMatchObject({ title: 'Closed won' })
    expect(canUndo(changed)).toBe(true)

    const undone = undoDraft(changed)
    expect(undone.current).toBe(saved)
    expect(canUndo(undone)).toBe(false)
    expect(canRedo(undone)).toBe(true)
  })

  test('redo goes forward again, step by step', () => {
    const first = titled('A')
    const second = titled('B')
    const stack = applyDraft(applyDraft(startDraft(saved), first), second)
    const back = undoDraft(undoDraft(stack))
    expect(back.current).toBe(saved)
    expect(redoDraft(back).current).toBe(first)
    expect(redoDraft(redoDraft(back)).current).toBe(second)
    expect(canRedo(redoDraft(redoDraft(back)))).toBe(false)
  })

  test('a new change after an undo clears what redo would have brought back', () => {
    const stack = undoDraft(applyDraft(startDraft(saved), titled('A')))
    const branched = applyDraft(stack, titled('B'))
    expect(canRedo(branched)).toBe(false)
    expect(branched.current.blocks[0]).toMatchObject({ title: 'B' })
    expect(undoDraft(branched).current).toBe(saved)
  })

  test('undo and redo at the ends of the stack change nothing', () => {
    const stack = startDraft(saved)
    expect(undoDraft(stack)).toBe(stack)
    expect(redoDraft(stack)).toBe(stack)
  })

  test('a run of changes with the same merge key is one step, as keystrokes in one field are', () => {
    let stack = startDraft(saved)
    for (const title of ['C', 'Cl', 'Clo']) stack = applyDraft(stack, titled(title), { merge: 'won.title' })
    expect(stack.current.blocks[0]).toMatchObject({ title: 'Clo' })
    expect(undoDraft(stack).current).toBe(saved)
  })

  test('a change under another key, or after an undo, starts a step of its own', () => {
    const typed = applyDraft(startDraft(saved), titled('A'), { merge: 'won.title' })
    const other = applyDraft(typed, titled('B'), { merge: 'won.description' })
    expect(undoDraft(other).current.blocks[0]).toMatchObject({ title: 'A' })

    const redone = redoDraft(undoDraft(typed))
    const again = applyDraft(redone, titled('AB'), { merge: 'won.title' })
    expect(undoDraft(again).current.blocks[0]).toMatchObject({ title: 'A' })
    expect(withDashboard(saved, { currency: 'EUR' }).currency).toBe('EUR')
    expect(withDashboard({ ...saved, currency: 'EUR' }, { currency: undefined }).currency).toBeUndefined()
    expect(withWidget(saved, 'won', { description: 'Total closed won' }).blocks[0]).toMatchObject({
      description: 'Total closed won',
    })
    expect(
      withWidget(withWidget(saved, 'won', { description: 'Total closed won' }), 'won', { description: '  ' })
        .blocks[0],
    ).not.toHaveProperty('description')
  })
})

describe('the stack kept across a reload', () => {
  const edited = applyDraft(applyDraft(startDraft(saved), titled('A')), titled('AB'))

  test('comes back whole when the engine still holds the draft it ended at', () => {
    const restored = restoredStack(storedStack(edited), titled('AB'))
    expect(restored?.current).toEqual(titled('AB'))
    expect(restored && undoDraft(undoDraft(restored)).current).toEqual(saved)
  })

  test('is dropped when the draft moved on without it, or when what was kept is not a stack', () => {
    expect(restoredStack(storedStack(edited), titled('ABC'))).toBeUndefined()
    expect(restoredStack('{"current":1}', saved)).toBeUndefined()
    expect(restoredStack('not json', saved)).toBeUndefined()
    expect(restoredStack(null, saved)).toBeUndefined()
  })
})

describe('what an undo or redo brings back, for the editor to select', () => {
  test('a deleted block it brings back, or a block it changes back', () => {
    const removed = withoutBlock(saved, 'won').definition
    expect(blockBroughtBack(removed, saved)).toBe('won')
    expect(blockBroughtBack(titled('A'), saved)).toBe('won')
  })

  test('nothing when the step only took a block away, or touched no block', () => {
    const added = withBlockAdded(saved, { id: 'note', type: 'text', markdown: 'Hi' })
    expect(blockBroughtBack(added, saved)).toBeUndefined()
    expect(blockBroughtBack(withDashboard(saved, { title: 'Pipeline' }), saved)).toBeUndefined()
  })
})

describe("the agent's steps", () => {
  const asBar = withWidget(saved, 'won', { type: 'bar' })
  const asBarTitled = withWidget(asBar, 'won', { title: 'Won by month' })

  test("a turn's edits are one step, marked with the blocks and filters they touched, undone as one", () => {
    const manual = applyDraft(startDraft(saved), titled('A'))
    const first = applyAgentDraft(manual, asBar, { turnId: 't1', blocks: [], filters: ['stage'] })
    const second = applyAgentDraft(first, asBarTitled, {
      turnId: 't1',
      blocks: ['won', 'intro'],
      filters: [],
    })

    expect(second.current).toBe(asBarTitled)
    expect(second.agent).toEqual({ turnId: 't1', blocks: ['won', 'intro'], filters: ['stage'] })
    const undone = undoAgent(second)
    expect(undone.current).toBe(manual.current)
    expect(undone.agent).toBeUndefined()
    expect(canRedo(undone)).toBe(true)
  })

  test("another turn's edit is a step of its own", () => {
    const first = applyAgentDraft(startDraft(saved), asBar, { turnId: 't1', blocks: ['won'], filters: [] })
    const second = applyAgentDraft(first, asBarTitled, { turnId: 't2', blocks: ['won'], filters: [] })
    expect(undoDraft(second).current).toBe(asBar)
  })

  test('Keep drops the mark and keeps the change; a change by hand keeps it too', () => {
    const marked = applyAgentDraft(startDraft(saved), asBar, { turnId: 't1', blocks: ['won'], filters: [] })
    const kept = keepAgent(marked)
    expect(kept.current).toBe(asBar)
    expect(kept.agent).toBeUndefined()

    const touched = applyDraft(marked, withWidget(asBar, 'won', { title: 'B' }))
    expect(touched.agent).toBeUndefined()
    expect(undoDraft(touched).current).toBe(asBar)
  })

  test("any other step ends the mark, since Undo could then no longer take back the agent's edit alone", () => {
    const marked = applyAgentDraft(startDraft(saved), asBar, { turnId: 't1', blocks: ['won'], filters: [] })
    const touched = applyDraft(marked, withWidget(asBar, 'won', { title: 'B' }))
    expect(undoAgent(touched)).toBe(touched)
  })

  test('undo or redo past the mark ends it, and Undo without one changes nothing', () => {
    const marked = applyAgentDraft(startDraft(saved), asBar, { turnId: 't1', blocks: ['won'], filters: [] })
    expect(undoDraft(marked).agent).toBeUndefined()
    expect(redoDraft(undoDraft(marked)).agent).toBeUndefined()
    const plain = startDraft(saved)
    expect(undoAgent(plain)).toBe(plain)
  })
})

describe('the stack after a save refused for a newer version (409)', () => {
  const theirs: DashboardDef = { ...saved, title: 'Pipeline' }
  const renamed = (title: string) => withDashboard(saved, { title })
  const refused = applyAgentDraft(applyDraft(startDraft(saved), renamed('A')), renamed('B'), {
    turnId: 't1',
    blocks: ['intro'],
    filters: [],
  })

  test('the refused draft is the stack to keep working on: undo, redo and the agent mark still answer', () => {
    expect(refused.current.title).toBe('B')
    expect(refused.agent).toEqual({ turnId: 't1', blocks: ['intro'], filters: [] })
    expect(undoAgent(refused).current.title).toBe('A')
    expect(redoDraft(undoAgent(refused)).current.title).toBe('B')
  })

  test('starting again from theirs leaves nothing to undo back into the refused draft, and no mark', () => {
    const again = startDraft(theirs)
    expect(again.current.title).toBe('Pipeline')
    expect(canUndo(again)).toBe(false)
    expect(canRedo(again)).toBe(false)
    expect(again.agent).toBeUndefined()
  })
})

describe('withWidget', () => {
  test("replaces the named widget's fields and leaves every other block as it was", () => {
    const next = withWidget(saved, 'won', { title: 'Closed won' })
    expect(next.blocks[0]).toEqual({ id: 'won', type: 'kpi', title: 'Closed won', sql: 'select 1 as value' })
    expect(next.blocks[1]).toBe(saved.blocks[1])
    expect(saved.blocks[0]).toMatchObject({ title: 'Won' })
  })

  test('leaves a text block of that id alone', () => {
    expect(withWidget(saved, 'intro', { title: 'Nope' }).blocks[1]).toBe(saved.blocks[1])
  })
})

const sampleDashboard: DashboardDef = {
  id: 'sales',
  title: 'Sales pipeline',
  blocks: [
    { id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value', width: 'quarter', height: 'short' },
    {
      id: 'revenue_by_month',
      type: 'line',
      title: 'Revenue by month',
      sql: 'select month, revenue from revenue',
      x: 'month',
      y: ['revenue'],
      format: 'currency',
      columns: { revenue: { label: 'Revenue', color: 'chart-2' } },
      width: 'two_thirds',
      height: 'tall',
    },
    { id: 'intro', type: 'text', markdown: '## Intro' },
  ],
}

const ids = (definition: DashboardDef) => definition.blocks.map((block) => block.id)
const heading = { id: 'heading', type: 'text', markdown: '## New section' } as const

describe('withBlockAdded', () => {
  test('puts the block after the one named', () => {
    expect(ids(withBlockAdded(sampleDashboard, heading, 'won'))).toEqual([
      'won',
      'heading',
      'revenue_by_month',
      'intro',
    ])
  })

  test('puts the block at the end with none named, or one no longer there', () => {
    expect(ids(withBlockAdded(sampleDashboard, heading))).toEqual([
      'won',
      'revenue_by_month',
      'intro',
      'heading',
    ])
    expect(ids(withBlockAdded(sampleDashboard, heading, 'gone'))).toEqual([
      'won',
      'revenue_by_month',
      'intro',
      'heading',
    ])
  })
})

describe('textBlock', () => {
  test('starts each kind with text the block can save, full width, its id named for the kind', () => {
    for (const kind of ['heading', 'text', 'callout', 'divider'] as const) {
      const block = textBlock(sampleDashboard, kind)
      expect(block).toMatchObject({ id: kind, type: 'text', width: 'full' })
      expect(block.markdown.trim()).not.toBe('')
    }
    expect(textBlock(sampleDashboard, 'heading').markdown).toStartWith('## ')
  })

  test('numbers the id when the kind is taken', () => {
    const one = withBlockAdded(sampleDashboard, textBlock(sampleDashboard, 'heading'))
    const two = withBlockAdded(one, textBlock(one, 'heading'))
    expect(ids(two).slice(-2)).toEqual(['heading', 'heading_2'])
    expect(textBlock(two, 'heading').id).toBe('heading_3')
  })
})

describe('withBlockDuplicated', () => {
  test('copies every setting under a new id, right after the original, and selects the copy', () => {
    const { definition, selected } = withBlockDuplicated(sampleDashboard, 'revenue_by_month')
    expect(ids(definition)).toEqual(['won', 'revenue_by_month', 'revenue_by_month_2', 'intro'])
    expect(selected).toBe('revenue_by_month_2')
    expect(definition.blocks[2]).toEqual({
      id: 'revenue_by_month_2',
      type: 'line',
      title: 'Revenue by month (copy)',
      sql: 'select month, revenue from revenue',
      x: 'month',
      y: ['revenue'],
      format: 'currency',
      columns: { revenue: { label: 'Revenue', color: 'chart-2' } },
      width: 'two_thirds',
      height: 'tall',
    })
  })

  test('a copy of a copy takes the next free number of the original', () => {
    const once = withBlockDuplicated(sampleDashboard, 'revenue_by_month').definition
    const twice = withBlockDuplicated(once, 'revenue_by_month_2')
    expect(twice.selected).toBe('revenue_by_month_3')
    expect(withBlockDuplicated(twice.definition, 'revenue_by_month').selected).toBe('revenue_by_month_4')
  })

  test('keeps a number that belongs to the id itself', () => {
    const top: WidgetDef = { id: 'top_10', type: 'table', title: 'Top', sql: 'select 1' }
    expect(withBlockDuplicated({ ...sampleDashboard, blocks: [top] }, 'top_10').selected).toBe('top_10_2')
  })

  test('copies a text block as it is', () => {
    const { definition } = withBlockDuplicated(sampleDashboard, 'intro')
    expect(definition.blocks.at(-1)).toEqual({ id: 'intro_2', type: 'text', markdown: '## Intro' })
  })

  test('changes nothing for an id not on the dashboard', () => {
    expect(withBlockDuplicated(sampleDashboard, 'gone')).toEqual({
      definition: sampleDashboard,
      selected: undefined,
    })
  })
})

describe('withoutBlock', () => {
  test('removes the block and selects the one that took its place', () => {
    const { definition, selected } = withoutBlock(sampleDashboard, 'won')
    expect(ids(definition)).toEqual(['revenue_by_month', 'intro'])
    expect(selected).toBe('revenue_by_month')
  })

  test('selects the one before when the last block goes, and nothing when no block is left', () => {
    expect(withoutBlock(sampleDashboard, 'intro').selected).toBe('revenue_by_month')
    const single: DashboardDef = { ...sampleDashboard, blocks: sampleDashboard.blocks.slice(0, 1) }
    expect(withoutBlock(single, 'won')).toEqual({
      definition: { ...sampleDashboard, blocks: [] },
      selected: undefined,
    })
  })
})

describe('withText', () => {
  test("replaces a text block's Markdown and leaves a widget of that id alone", () => {
    expect(withText(sampleDashboard, 'intro', '## Pipeline').blocks[2]).toEqual({
      id: 'intro',
      type: 'text',
      markdown: '## Pipeline',
    })
    expect(withText(sampleDashboard, 'won', 'nope').blocks[0]).toBe(sampleDashboard.blocks[0])
  })
})

describe('withWidth', () => {
  test('sets the width of any block, a widget or text, and leaves the others as they were', () => {
    const wide = withWidth(saved, 'intro', 'half')
    expect(wide.blocks[1]).toEqual({ id: 'intro', type: 'text', markdown: '## Intro', width: 'half' })
    expect(wide.blocks[0]).toBe(saved.blocks[0])
    expect(withWidth(saved, 'won', 'third').blocks[0]).toMatchObject({ id: 'won', width: 'third' })
  })
})

const filtered: DashboardDef = {
  ...saved,
  filters: [
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
    { id: 'owner', label: 'Owner', type: 'select', multiple: true },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'auto' },
  ],
}
const filterIds = (definition: DashboardDef) => definition.filters?.map((filter) => filter.id)

describe("the dashboard's own fields", () => {
  test('withDashboard sets the title and description and keeps the blocks and filters', () => {
    const next = withDashboard(filtered, { title: 'Pipeline', description: 'For the Monday review.' })
    expect(next).toMatchObject({ title: 'Pipeline', description: 'For the Monday review.' })
    expect(next.blocks).toBe(filtered.blocks)
    expect(next.filters).toBe(filtered.filters)
  })

  test('a description emptied out leaves the field, rather than an empty one in the file', () => {
    const described = withDashboard(saved, { description: 'For the Monday review.' })
    expect('description' in withDashboard(described, { description: '' })).toBe(false)
    expect('description' in withDashboard(described, { description: '  ' })).toBe(false)
  })
})

describe('filters in the draft', () => {
  test("withFilter replaces the named filter's fields and leaves the others", () => {
    const next = withFilter(filtered, 'period', { default: 'last_90_days' })
    expect(next.filters?.[0]).toEqual({
      id: 'period',
      label: 'Period',
      type: 'date_range',
      default: 'last_90_days',
    })
    expect(next.filters?.[1]).toBe(filtered.filters?.[1])
  })

  test('a field patched to undefined leaves the filter', () => {
    const next = withFilter(filtered, 'owner', { multiple: undefined })
    expect('multiple' in next.filters![1]!).toBe(false)
  })

  test('withFilterMoved moves a filter one place along the bar, and no further than its ends', () => {
    expect(filterIds(withFilterMoved(filtered, 'owner', -1))).toEqual(['owner', 'period', 'grain'])
    expect(filterIds(withFilterMoved(filtered, 'owner', 1))).toEqual(['period', 'grain', 'owner'])
    expect(withFilterMoved(filtered, 'period', -1)).toBe(filtered)
    expect(withFilterMoved(filtered, 'grain', 1)).toBe(filtered)
  })

  test('withoutFilter removes it and leaves the widgets for their own errors', () => {
    const next = withoutFilter(filtered, 'owner')
    expect(filterIds(next)).toEqual(['period', 'grain'])
    expect(next.blocks).toBe(filtered.blocks)
  })
})

describe('withLayout', () => {
  const laidOut: DashboardDef = {
    ...saved,
    blocks: [
      { id: 'won', type: 'kpi', title: 'Won', sql: 'select 1 as value', width: 'quarter', height: 'short' },
      { id: 'lost', type: 'kpi', title: 'Lost', sql: 'select 2 as value', width: 'quarter', height: 'short' },
      { id: 'intro', type: 'text', markdown: '## Intro', width: 'full' },
    ],
  }
  const swapped = [
    { id: 'lost', width: 'quarter', height: 'short' },
    { id: 'won', width: 'quarter', height: 'short' },
    { id: 'intro', width: 'full' },
  ] as const

  test('puts the blocks in the order the layout lists them, each one otherwise as it was', () => {
    const next = withLayout(laidOut, [...swapped])
    expect(next.blocks.map((block) => block.id)).toEqual(['lost', 'won', 'intro'])
    expect(next.blocks[0]).toEqual({
      id: 'lost',
      type: 'kpi',
      title: 'Lost',
      sql: 'select 2 as value',
      width: 'quarter',
      height: 'short',
    })
  })

  test("sets each block's width, and a widget's height, from the layout", () => {
    const next = withLayout(laidOut, [
      { id: 'won', width: 'half', height: 'tall' },
      { id: 'lost', width: 'quarter', height: 'short' },
      { id: 'intro', width: 'two_thirds' },
    ])
    expect(next.blocks[0]).toMatchObject({ id: 'won', width: 'half', height: 'tall' })
    expect(next.blocks[2]).toEqual({ id: 'intro', type: 'text', markdown: '## Intro', width: 'two_thirds' })
  })

  test('keeps a block the layout leaves out, after the ones it lists', () => {
    const next = withLayout(laidOut, [{ id: 'intro', width: 'full' }])
    expect(next.blocks.map((block) => block.id)).toEqual(['intro', 'won', 'lost'])
  })

  test('a move is one step that undo takes back and redo brings again', () => {
    const moved = withLayout(laidOut, [...swapped])
    const stack = applyDraft(startDraft(laidOut), moved)
    expect(undoDraft(stack).current).toBe(laidOut)
    expect(redoDraft(undoDraft(stack)).current).toBe(moved)
  })
})
