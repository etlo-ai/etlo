import { expect, test } from 'bun:test'
import { lineageGraph } from '~/features/data/tables/lineage-flow-graph'
import { bandAroundFocus, bandOf, graphInView } from '~/features/data/tables/lineage-flow-viewport'
import type { LineageResult } from '~/lib/engine'

const WIDGETS = 200

const widget = (index: number) => ({
  dashboardId: 'sales',
  dashboardTitle: 'Sales',
  widgetId: `w${String(index).padStart(3, '0')}`,
  widgetTitle: `Widget ${String(index).padStart(3, '0')}`,
  column: null,
  via: 'projection' as const,
  clauses: [],
  partial: false,
})

const dealSource: LineageResult = {
  target: { table: 'demo.deal', tableKind: 'source', column: null },
  partial: false,
  partialNodes: [],
  upstream: { tables: [], projection: [], filters: [] },
  downstream: {
    models: [
      {
        table: 'models.deals',
        model: 'deals',
        column: null,
        via: 'projection',
        clauses: [],
        direct: true,
        partial: false,
      },
    ],
    metrics: [],
    widgets: [],
    liveValues: [],
  },
  columns: [],
}

const dealsModel: LineageResult = {
  target: { table: 'models.deals', tableKind: 'model', column: null },
  partial: false,
  partialNodes: [],
  upstream: {
    tables: [{ table: 'demo.deal', tableKind: 'source', direct: true, partial: false }],
    projection: [],
    filters: [],
  },
  downstream: {
    models: [],
    metrics: [],
    widgets: Array.from({ length: WIDGETS }, (_, index) => widget(index)),
    liveValues: [],
  },
  columns: [],
}

const tallGraph = () =>
  lineageGraph({
    lineages: new Map([
      ['demo.deal', dealSource],
      ['models.deals', dealsModel],
    ]),
    focusTable: 'models.deals',
    focusColumns: ['id', 'amount'],
    columnLineage: null,
  })

test('the band is the scrolled part and some more, moving only in steps as the graph scrolls', () => {
  expect(bandOf(0, 600)).toEqual({ topPx: -200, bottomPx: 800 })
  expect(bandOf(120, 600)).toEqual({ topPx: -200, bottomPx: 1000 })
  expect(bandOf(150, 600)).toEqual(bandOf(120, 600))
  expect(bandOf(500, 600)).toEqual({ topPx: 200, bottomPx: 1400 })
})

test('a graph taller than the screen opens on the focused table, with only the nodes around it', () => {
  const graph = tallGraph()
  const focus = graph.nodes.find((node) => node.focus)!
  expect(graph.heightPx).toBeGreaterThan(8_000)

  const band = bandAroundFocus(graph.nodes)
  const inView = graphInView(graph, band)

  expect(band.topPx).toBeLessThan(focus.yPx)
  expect(band.bottomPx).toBeGreaterThan(focus.yPx + focus.heightPx)
  expect(inView.nodes.map((node) => node.id)).toContain('models.deals')
  expect(inView.nodes.map((node) => node.id)).toContain('demo.deal')
  expect(inView.nodes.length).toBeLessThan(60)
  expect(inView.frames).toHaveLength(1)
})

test('an edge to a node far outside the band is still drawn where it crosses the band', () => {
  const graph = tallGraph()
  const band = bandAroundFocus(graph.nodes)
  const inView = graphInView(graph, band)
  const first = graph.nodes.find((node) => node.label === 'Widget 000')!
  const last = graph.nodes.find((node) => node.label === `Widget ${WIDGETS - 1}`)!

  expect(inView.nodes).not.toContain(first)
  expect(inView.nodes).not.toContain(last)
  expect(inView.edges.some((edge) => edge.to === first.id)).toBe(true)
  expect(inView.edges.some((edge) => edge.to === last.id)).toBe(true)

  const atTop = graphInView(graph, bandOf(0, 600))
  expect(atTop.nodes).toContain(first)
  expect(atTop.edges.some((edge) => edge.to === last.id)).toBe(false)
})
