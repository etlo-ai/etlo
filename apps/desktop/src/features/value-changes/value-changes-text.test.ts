import { expect, test } from 'bun:test'
import type { KeptValueChanges } from '~/lib/engine'
import {
  alsoMovedNote,
  changeLines,
  changeTexts,
  othersMovedLine,
  valueChangesLine,
} from './value-changes-text'
import { causeNames, keptChanges, widgetChange } from './value-changes-fixtures'

test('a turn that moved widgets counts them, and names no dashboard when some are only counted', () => {
  const changes = keptChanges({
    changed: [widgetChange('Revenue'), widgetChange('Deals'), widgetChange('Win rate')],
    notListed: 1,
    unchanged: 11,
  })
  expect(valueChangesLine(changes)).toBe('4 widgets changed')
})

test('one moved widget is one widget, on the dashboard it is on', () => {
  expect(valueChangesLine(keptChanges({ changed: [widgetChange('Revenue')], unchanged: 0 }))).toBe(
    '1 widget changed on Sales',
  )
  const two = keptChanges({
    changed: [widgetChange('Revenue'), widgetChange('Deals', { dashboard: 'Pipeline' })],
  })
  expect(valueChangesLine(two)).toBe('2 widgets changed on 2 dashboards')
})

test('a turn that changed only checks leads with them', () => {
  const item = { model: 'deals', id: 'u', kind: 'unique', onFail: 'block', summary: 'id is unique' } as const
  const changes = keptChanges({
    unchanged: 9,
    checkChanges: { added: [item, { ...item, id: 'v' }], edited: [item], removed: [], downgraded: [] },
  })
  expect(valueChangesLine(changes)).toBe('Added 2 checks · changed 1 check · no dashboard changed')
})

test('a turn that moved no value says so, also when it added widgets', () => {
  expect(valueChangesLine(keptChanges({ changed: [], unchanged: 15, added: 2 }))).toBe('No dashboard changed')
})

test('a one-row result shows old → new in its column’s format and the dashboard’s currency', () => {
  const entry = widgetChange('Revenue', {
    currency: 'EUR',
    changes: [
      {
        kind: 'values',
        columns: [{ column: 'value', before: 1200, after: 1350, format: { format: 'currency' } }],
      },
    ],
  })
  expect(changeTexts(entry)).toEqual(['€1,200 → €1,350'])
})

test('a one-row result with no currency of its own uses the app’s default', () => {
  const entry = widgetChange('Revenue', {
    changes: [
      {
        kind: 'values',
        columns: [{ column: 'value', before: 1200, after: null, format: { format: 'currency' } }],
      },
    ],
  })
  expect(changeTexts(entry)).toEqual(['$1,200 → —'])
})

test('several differing columns of one row are named, and a date reads as a date', () => {
  const entry = widgetChange('Last deal', {
    changes: [
      {
        kind: 'values',
        columns: [
          { column: 'amount', before: 0.25, after: 0.5, format: { format: 'percent' } },
          { column: 'closed_on', before: '2026-03-01', after: '2026-04-02', format: {} },
        ],
      },
    ],
  })
  expect(changeTexts(entry)).toEqual(['amount: 25% → 50%', 'closed_on: Mar 1, 2026 → Apr 2, 2026'])
})

test('a struct, a list and a struct with a field named toString read as the data grid shows them', () => {
  const entry = widgetChange('Shape', {
    changes: [
      {
        kind: 'values',
        columns: [
          { column: 'point', before: { x: 1 }, after: { x: 2 }, format: {} },
          { column: 'tags', before: [1, 2], after: [1, 3], format: {} },
          { column: 'odd', before: { toString: 1 }, after: { toString: 2 }, format: {} },
        ],
      },
    ],
  })
  expect(changeTexts(entry)).toEqual([
    'point: {"x":1} → {"x":2}',
    'tags: [1,2] → [1,3]',
    'odd: {"toString":1} → {"toString":2}',
  ])
})

test('a larger result counts the rows that differ', () => {
  const entry = widgetChange('Deals by owner', {
    changes: [{ kind: 'rows', rowsBefore: 90, rowsAfter: 90, onlyBefore: 12, onlyAfter: 12 }],
  })
  expect(changeTexts(entry)).toEqual(['12 of 90 rows changed'])
})

test('a larger result whose row count changed says from what to what', () => {
  const entry = widgetChange('Deals by owner', {
    changes: [{ kind: 'rows', rowsBefore: 90, rowsAfter: 80, onlyBefore: 10, onlyAfter: 0 }],
  })
  expect(changeTexts(entry)).toEqual(['10 of 90 rows changed · 90 → 80 rows'])
})

test('a re-sorted result and a change of columns each have their wording', () => {
  const entry = widgetChange('Deals', {
    changes: [
      {
        kind: 'columns',
        added: ['region'],
        removed: ['team', 'owner'],
        renamed: [{ before: 'amt', after: 'amount' }],
      },
      { kind: 'order' },
    ],
  })
  expect(changeTexts(entry)).toEqual([
    'Columns: added region · removed team, owner · renamed amt → amount',
    'Same rows, different order',
  ])
})

test('a widget that now fails shows its error, and one that works again says so', () => {
  const failing = widgetChange('Revenue', {
    changes: [{ kind: 'fails', error: 'Column "amount" not found' }],
  })
  const repaired = widgetChange('Deals', { changes: [{ kind: 'works-again' }] })
  expect(changeTexts(failing)).toEqual(['Fails: Column "amount" not found'])
  expect(changeTexts(repaired)).toEqual(['Works again'])
})

test('widgets and models that now fail are named in the line itself', () => {
  const changes = keptChanges({
    changed: [widgetChange('Revenue', { changes: [{ kind: 'fails', error: 'x' }] }), widgetChange('Deals')],
    failingModels: [{ name: 'deals', error: 'y' }],
    unchanged: 11,
  })
  expect(valueChangesLine(changes)).toBe('Now failing: model deals, "Revenue" · 2 widgets changed on Sales')
})

test('the line names at most three that now fail and counts the rest', () => {
  const failing = (title: string) => widgetChange(title, { changes: [{ kind: 'fails', error: 'x' }] })
  const changes = keptChanges({ changed: ['A', 'B', 'C', 'D', 'E'].map(failing) })
  expect(valueChangesLine(changes)).toBe('Now failing: "A", "B", "C" and 2 more · 5 widgets changed on Sales')
})

test('a model that now fails with no widget moved is named, and still failing widgets are counted', () => {
  const changes = keptChanges({
    failingModels: [{ name: 'deals', error: 'y' }],
    unchanged: 4,
    stillFailing: 2,
  })
  expect(valueChangesLine(changes)).toBe('Now failing: model deals · 2 still failing')
  expect(valueChangesLine(keptChanges({ unchanged: 4, stillFailing: 1 }))).toBe(
    'No dashboard changed · 1 still failing',
  )
})

const othersMoved = (causes: KeptValueChanges['othersMoved']['causes'], widgets = 3) =>
  othersMovedLine(keptChanges({ othersMoved: { widgets, causes } }), causeNames)

test('widgets that only a sync moved are counted with the source’s name', () => {
  expect(othersMoved([{ kind: 'sync', source: 'shopify', widgets: 3 }])).toBe(
    '3 others moved because Shopify synced',
  )
})

test('the clock, the project timezone and someone else’s save each have their wording', () => {
  expect(othersMoved([{ kind: 'clock', widgets: 1 }], 1)).toBe(
    '1 other moved because a new hour or day began',
  )
  expect(othersMoved([{ kind: 'project-timezone', widgets: 3 }])).toBe(
    '3 others moved because the project timezone changed',
  )
  expect(othersMoved([{ kind: 'dashboard-saved-elsewhere', dashboard: 'pipeline', widgets: 2 }])).toBe(
    '3 others moved because someone else saved dashboard Pipeline',
  )
  expect(othersMoved([{ kind: 'model-saved-elsewhere', model: 'deals', widgets: 3 }])).toBe(
    '3 others moved because someone else saved model deals',
  )
})

test('several causes are named together, syncs and saves each in one phrase', () => {
  expect(
    othersMoved(
      [
        { kind: 'sync', source: 'shopify', widgets: 2 },
        { kind: 'model-saved-elsewhere', model: 'deals', widgets: 1 },
        { kind: 'sync', source: 'hubspot', widgets: 1 },
        { kind: 'clock', widgets: 1 },
        { kind: 'dashboard-saved-elsewhere', dashboard: 'pipeline', widgets: 1 },
      ],
      5,
    ),
  ).toBe(
    '5 others moved because Shopify and HubSpot synced, a new hour or day began, and someone else saved model deals and dashboard Pipeline',
  )
})

test('a source or dashboard with no name known is named by its id', () => {
  expect(othersMoved([{ kind: 'sync', source: 'stripe_2', widgets: 3 }])).toBe(
    '3 others moved because stripe_2 synced',
  )
  expect(othersMoved([{ kind: 'dashboard-saved-elsewhere', dashboard: 'gone', widgets: 3 }])).toBe(
    '3 others moved because someone else saved dashboard gone',
  )
})

test('no others moved, no line', () => {
  expect(othersMovedLine(keptChanges({}), causeNames)).toBeNull()
})

test('a listed widget a sync moved too carries the note that new data also arrived', () => {
  const entry = widgetChange('Revenue', { alsoMovedBy: [{ kind: 'sync', source: 'shopify' }] })
  expect(alsoMovedNote(entry, causeNames)).toBe('New data also arrived: Shopify synced')
})

test('a listed widget another cause moved too names it', () => {
  const entry = widgetChange('Revenue', {
    alsoMovedBy: [{ kind: 'sync', source: 'shopify' }, { kind: 'clock' }],
  })
  expect(alsoMovedNote(entry, causeNames)).toBe(
    'Also moved because Shopify synced and a new hour or day began',
  )
  expect(alsoMovedNote(widgetChange('Deals'), causeNames)).toBeNull()
})

test('a KPI shows only its own number, compact when large, with how much it moved', () => {
  const entry = widgetChange('Won revenue', {
    widgetType: 'kpi',
    changes: [
      {
        kind: 'values',
        columns: [
          { column: 'value', before: 6_987_980, after: 6_828_280, format: { format: 'currency' } },
          { column: 'previous', before: 6_804_730, after: 6_625_370, format: { format: 'currency' } },
          { column: 'goal', before: 7_485_203, after: 7_287_907, format: { format: 'currency' } },
        ],
      },
    ],
  })
  expect(changeLines(entry)).toMatchObject([
    { kind: 'value', column: null, before: '$7M', after: '$6.8M', delta: '−2.3%' },
  ])
})

test('a rate moves in points, not a percent of a percent', () => {
  const entry = widgetChange('Win rate', {
    changes: [
      {
        kind: 'values',
        columns: [{ column: 'value', before: 0.386, after: 0.38, format: { format: 'percent' } }],
      },
    ],
  })
  expect(changeLines(entry)).toMatchObject([{ delta: '−0.6 pt' }])
})

test('a number that fell is bad unless lower is better, as on the dashboard', () => {
  const fell = (lowerIsBetter: boolean) =>
    widgetChange('Churn', {
      widgetType: 'kpi',
      lowerIsBetter,
      changes: [{ kind: 'values', columns: [{ column: 'value', before: 10, after: 8, format: {} }] }],
    })
  expect(changeLines(fell(false))).toMatchObject([{ tone: 'bad', delta: '−20%' }])
  expect(changeLines(fell(true))).toMatchObject([{ tone: 'good' }])
})

test("a chart's changed rows are named the way the chart draws them", () => {
  const rows = (widgetType: 'bar' | 'line' | 'pie', onlyAfter: number) =>
    widgetChange('Deals', {
      widgetType,
      changes: [{ kind: 'rows', rowsBefore: 8, rowsAfter: 8, onlyBefore: onlyAfter, onlyAfter }],
    })
  expect(changeTexts(rows('bar', 8))).toEqual(['All 8 bars changed'])
  expect(changeTexts(rows('line', 3))).toEqual(['3 of 8 points changed'])
  expect(changeTexts(rows('pie', 1))).toEqual(['1 of 8 slices changed'])
})

test('a one-row table keeps every changed column; only a KPI narrows to its value', () => {
  const changes = [
    {
      kind: 'values' as const,
      columns: [
        { column: 'value', before: 1, after: 2, format: {} },
        { column: 'status', before: 'open', after: 'won', format: {} },
      ],
    },
  ]
  expect(changeTexts(widgetChange('Latest deal', { widgetType: 'table', changes }))).toEqual([
    'value: 1 → 2',
    'status: open → won',
  ])
  expect(changeTexts(widgetChange('Deals', { widgetType: 'kpi', changes }))).toEqual(['1 → 2'])
})

test('a turn that changed only checks still counts the widgets that keep failing', () => {
  const item = { model: 'deals', id: 'u', kind: 'unique', onFail: 'block', summary: 'id is unique' } as const
  const changes = keptChanges({
    stillFailing: 2,
    checkChanges: { added: [item], edited: [], removed: [], downgraded: [] },
  })
  expect(valueChangesLine(changes)).toBe('Added 1 check · no dashboard changed · 2 still failing')
})
