import { expect, test } from 'bun:test'
import { GRAPH, lineageGraph, rowAnchorPx } from '~/features/data/tables/lineage-flow-graph'
import type { LineageResult } from '~/lib/engine'

const dealSource: LineageResult = {
  target: { table: 'demo.deal', tableKind: 'source', column: null },
  partial: false,
  partialNodes: [],
  upstream: { tables: [], projection: [], filters: [] },
  downstream: { models: [], metrics: [], widgets: [], liveValues: [] },
  columns: [],
}

const unrelatedSource: LineageResult = {
  target: { table: 'demo.unrelated', tableKind: 'source', column: null },
  partial: false,
  partialNodes: [],
  upstream: { tables: [], projection: [], filters: [] },
  downstream: { models: [], metrics: [], widgets: [], liveValues: [] },
  columns: [],
}

const dealsModel: LineageResult = {
  target: { table: 'models.deals', tableKind: 'model', column: null },
  partial: false,
  partialNodes: [],
  upstream: {
    tables: [{ table: 'demo.deal', tableKind: 'source', direct: true, partial: false }],
    projection: [{ table: 'demo.deal', tableKind: 'source', column: 'amount', direct: true }],
    filters: [],
  },
  downstream: {
    models: [],
    metrics: [],
    widgets: [
      {
        dashboardId: 'sales',
        dashboardTitle: 'Sales',
        widgetId: 'rev',
        widgetTitle: 'Revenue',
        column: null,
        via: 'projection',
        clauses: [],
        partial: false,
      },
    ],
    liveValues: [],
  },
  columns: [
    {
      column: 'amount',
      upstream: [{ table: 'demo.deal', tableKind: 'source', column: 'amount', direct: true }],
    },
  ],
}

const amountColumn: LineageResult = {
  ...dealsModel,
  target: { table: 'models.deals', tableKind: 'model', column: 'amount' },
  upstream: {
    ...dealsModel.upstream,
    filters: [
      {
        table: 'demo.deal',
        tableKind: 'source',
        column: 'is_closed',
        clauses: ['where'],
        direct: true,
      },
    ],
  },
}

test('focused node stays pinned at the same yPx when selecting a column and rowAnchorPx accounts for the borders', () => {
  const lineages = new Map<string, LineageResult>([
    ['demo.deal', dealSource],
    ['models.deals', dealsModel],
  ])

  const tableLayout = lineageGraph({
    lineages,
    focusTable: 'models.deals',
    focusColumns: ['id', 'amount'],
    columnLineage: null,
  })
  const columnLayout = lineageGraph({
    lineages,
    focusTable: 'models.deals',
    focusColumns: ['id', 'amount'],
    columnLineage: amountColumn,
  })

  const tableFocus = tableLayout.nodes.find((node) => node.id === 'models.deals')!
  const columnFocus = columnLayout.nodes.find((node) => node.id === 'models.deals')!
  expect(columnFocus.yPx).toBe(tableFocus.yPx)

  const expectedAmountY =
    columnFocus.yPx +
    GRAPH.borderPx / 2 +
    GRAPH.headerPx +
    GRAPH.rowsBorderPx +
    1 * GRAPH.rowPx +
    GRAPH.rowPx / 2
  expect(rowAnchorPx(columnFocus, 'amount')).toBe(expectedAmountY)
})

test('the graph holds the tables the focused one reads or feeds, and none of the rest of the project', () => {
  const graph = lineageGraph({
    lineages: new Map<string, LineageResult>([
      ['demo.deal', dealSource],
      ['demo.unrelated', unrelatedSource],
      ['models.deals', dealsModel],
    ]),
    focusTable: 'models.deals',
    focusColumns: ['amount'],
    columnLineage: null,
  })

  expect(graph.nodes.map((node) => node.id).sort()).toEqual(['demo.deal', 'models.deals', 'w:sales:rev'])
})

test("a model's column says how many source columns feed it, and a source's column says nothing", () => {
  const rowNotes = (focusTable: string, focusColumns: string[]) =>
    lineageGraph({
      lineages: new Map<string, LineageResult>([
        ['demo.deal', { ...dealSource, columns: [{ column: 'amount', upstream: [] }] }],
        [
          'models.deals',
          { ...dealsModel, columns: [...dealsModel.columns, { column: 'today', upstream: [] }] },
        ],
      ]),
      focusTable,
      focusColumns,
      columnLineage: null,
    })
      .nodes.find((node) => node.id === focusTable)!
      .rows.map((row) => row.note)

  expect(rowNotes('models.deals', ['amount', 'today'])).toEqual(['1 src', 'expr'])
  expect(rowNotes('demo.deal', ['amount'])).toEqual([null])
})

test('widgets reading two independent tables keep edges from both parents', () => {
  const sharedWidget = {
    dashboardId: 'sales',
    dashboardTitle: 'Sales',
    widgetId: 'joined',
    widgetTitle: 'Joined KPI',
    column: null,
    via: 'projection' as const,
    clauses: [],
    partial: false,
  }
  const left: LineageResult = {
    ...dealSource,
    target: { table: 'demo.left', tableKind: 'source', column: null },
    downstream: { models: [], metrics: [], widgets: [sharedWidget], liveValues: [] },
  }
  const right: LineageResult = {
    ...dealSource,
    target: { table: 'demo.right', tableKind: 'source', column: null },
    downstream: { models: [], metrics: [], widgets: [sharedWidget], liveValues: [] },
  }
  const lineages = new Map<string, LineageResult>([
    ['demo.left', left],
    ['demo.right', right],
  ])

  const fromLeft = lineageGraph({
    lineages,
    focusTable: 'demo.left',
    focusColumns: [],
    columnLineage: null,
  })
  const fromRight = lineageGraph({
    lineages,
    focusTable: 'demo.right',
    focusColumns: [],
    columnLineage: null,
  })

  expect(fromLeft.nodes.some((node) => node.label === 'Joined KPI')).toBe(true)
  expect(fromRight.nodes.some((node) => node.label === 'Joined KPI')).toBe(true)
})

test("each layer's title sits just above its topmost node, or above the dashboard frame around its widgets", () => {
  const graph = lineageGraph({
    lineages: new Map<string, LineageResult>([
      ['demo.deal', dealSource],
      ['models.deals', dealsModel],
    ]),
    focusTable: 'models.deals',
    focusColumns: ['id', 'amount'],
    columnLineage: null,
  })
  const topOf = (id: string) => graph.nodes.find((node) => node.id === id)!.yPx

  expect(graph.layers).toEqual([
    { title: 'Sources', xPx: GRAPH.framePadPx, yPx: topOf('demo.deal') - GRAPH.titlePx },
    { title: 'Models', xPx: expect.any(Number), yPx: topOf('models.deals') - GRAPH.titlePx },
    { title: 'Widgets', xPx: expect.any(Number), yPx: graph.frames[0]!.yPx - GRAPH.titlePx },
  ])
  expect(Math.min(...graph.layers.map((layer) => layer.yPx))).toBeGreaterThanOrEqual(0)
})
