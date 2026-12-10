import { afterEach, describe, expect, spyOn, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import type {
  DashboardStreamFrame,
  DashboardStreamMetaFrame,
  DashboardStreamWidgetFrame,
} from '../engine-dashboard-stream.ts'
import {
  cleanup,
  demoEngine,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const authorized = { authorization: 'Bearer t' }

async function readNdjsonFrames(response: Response): Promise<DashboardStreamFrame[]> {
  const frames: DashboardStreamFrame[] = []
  const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    const lines = (buffered + value).split('\n')
    buffered = lines.pop() ?? ''
    for (const line of lines) {
      if (line.trim() !== '') frames.push(JSON.parse(line) as DashboardStreamFrame)
    }
  }
  if (buffered.trim() !== '') frames.push(JSON.parse(buffered) as DashboardStreamFrame)
  return frames
}

async function seedRegionOrders(engine: Awaited<ReturnType<typeof openTestEngine>>) {
  await engine.saveModel(
    owner,
    'regional_orders',
    "select 'US' as region, 100 as amount union all select 'EMEA' as region, 250 as amount union all select 'APAC' as region, 175 as amount",
  )
}

function multiWidgetDashboard(id: string): DashboardDef {
  return {
    id,
    title: 'Multi Widget',
    filters: [
      {
        id: 'region',
        label: 'Region',
        type: 'select',
        options: [
          { value: 'US', label: 'US' },
          { value: 'EMEA', label: 'EMEA' },
          { value: 'APAC', label: 'APAC' },
        ],
      },
    ],
    blocks: [
      { id: 'intro', type: 'text', markdown: 'Overview' },
      {
        id: 'w1',
        title: 'W1',
        type: 'kpi',
        sql: 'select sum(amount) as value from models.regional_orders where true [[and region = {{region}}]]',
        rows: 'select region, amount from models.regional_orders where true [[and region = {{region}}]]',
      },
      {
        id: 'w2',
        title: 'W2',
        type: 'kpi',
        sql: 'select count(*) as value from models.regional_orders where true [[and region = {{region}}]]',
      },
      {
        id: 'w3',
        title: 'W3',
        type: 'kpi',
        ignoresFilters: true,
        sql: 'select sum(amount) as value from models.regional_orders',
      },
      {
        id: 'w4',
        title: 'W4',
        type: 'kpi',
        sql: 'select avg(amount) as value from models.regional_orders where true [[and region = {{region}}]]',
      },
      {
        id: 'w5',
        title: 'W5',
        type: 'kpi',
        sql: 'select max(amount) as value from models.regional_orders where true [[and region = {{region}}]]',
      },
      {
        id: 'w6',
        title: 'W6',
        type: 'kpi',
        sql: 'select min(amount) as value from models.regional_orders where true [[and region = {{region}}]]',
      },
    ],
  }
}

describe('GET /api/dashboards/:id/stream', () => {
  test('emits NDJSON Frame 0 meta, individual widget frames, and done without gzip buffering', async () => {
    const engine = await openTestEngine()
    await seedRegionOrders(engine)
    await workspaceOf(engine).saveDashboard(multiWidgetDashboard('multi'))
    const server = serveTestEngine(engine)

    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/multi/stream`, {
      headers: { ...authorized, 'accept-encoding': 'gzip' },
    })

    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/x-ndjson')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-encoding')).toBeNull()

    const frames = await readNdjsonFrames(response)
    expect(frames[0]?.type).toBe('meta')
    expect(frames.at(-1)?.type).toBe('done')

    const meta = frames[0] as DashboardStreamMetaFrame
    expect(meta.dashboard.id).toBe('multi')
    expect(meta.unchanged).toEqual([])
    expect(meta.tables).toContain('models.regional_orders')
    expect(meta.timezone).toBeTruthy()
    expect(meta.head).toBeTruthy()

    const widgetFrames = frames.filter(
      (frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget',
    )
    const allWidgets = [...meta.widgets, ...widgetFrames.map((frame) => frame.widget)]
    expect(allWidgets.map((widget) => widget.id).sort()).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'])
    const w1 = allWidgets.find((widget) => widget.id === 'w1')
    expect(w1?.result?.rows).toEqual([{ value: 525 }])
    expect(w1?.rowsBehind).toBe(true)

    const jsonResponse = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/multi`, {
      headers: authorized,
    })
    expect(jsonResponse.status).toBe(200)
    const jsonPayload = (await jsonResponse.json()) as {
      dashboard: DashboardDef
      widgets: { id: string; rowsBehind?: boolean; result: { rows: unknown[] } | null }[]
    }
    expect(jsonPayload.dashboard.id).toBe('multi')
    expect(jsonPayload.widgets.find((w) => w.id === 'w1')?.rowsBehind).toBe(true)
  })

  test('streams warm cache hits in Frame 0 with zero subsequent widget frames', async () => {
    const engine = await openTestEngine()
    await seedRegionOrders(engine)
    await workspaceOf(engine).saveDashboard(multiWidgetDashboard('warm'))
    const server = serveTestEngine(engine)

    const first = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/warm/stream`, {
      headers: authorized,
    })
    await readNdjsonFrames(first)

    const second = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/warm/stream`, {
      headers: authorized,
    })
    const frames = await readNdjsonFrames(second)
    expect(frames).toHaveLength(2)
    const meta = frames[0] as DashboardStreamMetaFrame
    expect(meta.type).toBe('meta')
    expect(meta.widgets.map((widget) => widget.id)).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'])
    expect(meta.widgets.every((widget) => widget.cached)).toBe(true)
    expect(meta.widgets.find((widget) => widget.id === 'w1')?.rowsBehind).toBe(true)
    expect(Object.keys(meta.cacheKeys).sort()).toEqual(['w1', 'w2', 'w3', 'w4', 'w5', 'w6'])
    expect(frames[1]).toEqual({ type: 'done' })
  })

  test('skips unchanged and ignoresFilters widgets matching known cache keys', async () => {
    const engine = await openTestEngine()
    await seedRegionOrders(engine)
    await workspaceOf(engine).saveDashboard(multiWidgetDashboard('known_test'))
    const server = serveTestEngine(engine)

    const first = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/known_test/stream`, {
      headers: authorized,
    })
    const firstFrames = await readNdjsonFrames(first)
    const firstMeta = firstFrames[0] as DashboardStreamMetaFrame
    const known: Record<string, string> = { ...firstMeta.cacheKeys }
    for (const frame of firstFrames) {
      if (frame.type === 'widget' && frame.cacheKey) known[frame.widget.id] = frame.cacheKey
    }

    const cachedReads = spyOn(metaOf(engine).widgetCache, 'cachedWidget')
    onCleanup(() => cachedReads.mockRestore())

    const params = new URLSearchParams({
      filters: JSON.stringify({ region: 'EMEA' }),
      known: JSON.stringify(known),
    })
    const shifted = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/known_test/stream?${params.toString()}`,
      { headers: authorized },
    )
    const shiftedFrames = await readNdjsonFrames(shifted)
    const shiftedMeta = shiftedFrames[0] as DashboardStreamMetaFrame

    expect(shiftedMeta.unchanged).toEqual(['w3'])
    expect(shiftedMeta.widgets.find((w) => w.id === 'w3')).toBeUndefined()
    expect(cachedReads.mock.calls.some(([ref]) => ref.includes('/w3'))).toBe(false)
    const streamed = shiftedFrames.filter(
      (frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget',
    )
    expect(streamed.map((frame) => frame.widget.id).sort()).toEqual(['w1', 'w2', 'w4', 'w5', 'w6'])
    expect(streamed.find((frame) => frame.widget.id === 'w1')?.widget.result?.rows).toEqual([{ value: 250 }])
  })

  test('executes priority widgets ahead of non-priority widgets when more than 4 are pending', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'prio',
      title: 'Priority',
      blocks: Array.from({ length: 8 }, (_, index) => ({
        id: `w${index + 1}`,
        title: `W${index + 1}`,
        type: 'kpi' as const,
        sql:
          index < 6
            ? `select count(*) as value from range(200000) a, range(10) b where (a.range + b.range) % 7 = ${index}`
            : `select ${index + 1} as value`,
      })),
    })
    const server = serveTestEngine(engine)

    const params = new URLSearchParams({ priority: 'w7,w8' })
    const response = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/prio/stream?${params.toString()}`,
      { headers: authorized },
    )
    const frames = await readNdjsonFrames(response)
    const streamedIds = frames
      .filter((frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget')
      .map((frame) => frame.widget.id)

    expect(streamedIds.slice(0, 2).sort()).toEqual(['w7', 'w8'])
    expect(streamedIds).toHaveLength(8)
  })

  test('streams early widgets incrementally before slow widgets finish', async () => {
    const engine = await openTestEngine()
    await workspaceOf(engine).saveDashboard({
      id: 'incremental',
      title: 'Incremental',
      blocks: [
        { id: 'fast', title: 'Fast', type: 'kpi', sql: 'select 7 as value' },
        {
          id: 'slow',
          title: 'Slow',
          type: 'kpi',
          sql: 'select count(*) as value from range(80000) a, range(10) b where (a.range + b.range) % 13 = 0',
        },
      ],
    })
    const server = serveTestEngine(engine)

    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/incremental/stream`, {
      headers: authorized,
    })
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
    const arrivalTimes: Record<string, number> = {}
    let buffered = ''
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const lines = (buffered + value).split('\n')
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim() === '') continue
        const frame = JSON.parse(line) as DashboardStreamFrame
        const key = frame.type === 'widget' ? frame.widget.id : frame.type
        arrivalTimes[key] = performance.now()
      }
    }

    expect(arrivalTimes.meta).toBeDefined()
    expect(arrivalTimes.fast).toBeDefined()
    expect(arrivalTimes.slow).toBeDefined()
    expect(arrivalTimes.fast!).toBeLessThan(arrivalTimes.slow!)
  })

  test('refuses invalid known query parameter with 400', async () => {
    const engine = await openTestEngine()
    await seedRegionOrders(engine)
    await workspaceOf(engine).saveDashboard(multiWidgetDashboard('bad_param'))
    const server = serveTestEngine(engine)

    const badJson = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/bad_param/stream?known={`, {
      headers: authorized,
    })
    expect(badJson.status).toBe(400)

    const badShape = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/bad_param/stream?known=${encodeURIComponent('[1,2]')}`,
      { headers: authorized },
    )
    expect(badShape.status).toBe(400)
  })

  test('recomputes rowsBehind when a chart x axis changes to match its rows query while SQL stays cached', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'chart_orders',
      "select 'US' as region, 'books' as category, 100 as amount union all select 'EMEA' as region, 'games' as category, 250 as amount",
    )
    const dashboardFor = (x: string): DashboardDef => ({
      id: 'chart_rows_behind',
      title: 'Chart Rows Behind',
      blocks: [
        {
          id: 'chart',
          title: 'Sales',
          type: 'bar',
          x,
          y: 'total',
          sql: 'select region, category, sum(amount) as total from models.chart_orders group by 1, 2',
          rows: 'select region, amount from models.chart_orders',
        },
      ],
    })
    await workspaceOf(engine).saveDashboard(dashboardFor('category'))
    const server = serveTestEngine(engine)

    const first = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/chart_rows_behind/stream`, {
      headers: authorized,
    })
    const firstFrames = await readNdjsonFrames(first)
    const firstWidget = firstFrames.find(
      (frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget',
    )
    expect(firstWidget?.widget.id).toBe('chart')
    expect(firstWidget?.widget.rowsBehind).toBe(false)
    expect(firstWidget?.cacheKey).toBeTruthy()

    await workspaceOf(engine).saveDashboard(dashboardFor('region'))
    const secondParams = new URLSearchParams({
      known: JSON.stringify({ chart: firstWidget!.cacheKey }),
    })
    const second = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/chart_rows_behind/stream?${secondParams.toString()}`,
      { headers: authorized },
    )
    const secondFrames = await readNdjsonFrames(second)
    const secondMeta = secondFrames[0] as DashboardStreamMetaFrame

    expect(secondMeta.unchanged).toEqual([])
    expect(secondFrames.filter((frame) => frame.type === 'widget')).toEqual([])
    const updated = secondMeta.widgets.find((widget) => widget.id === 'chart')
    expect(updated?.cached).toBe(true)
    expect(updated?.rowsBehind).toBe(true)
    expect(secondMeta.cacheKeys.chart).toBeTruthy()
    expect(secondMeta.cacheKeys.chart).not.toBe(firstWidget!.cacheKey)

    const thirdParams = new URLSearchParams({
      known: JSON.stringify({ chart: secondMeta.cacheKeys.chart }),
    })
    const third = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/chart_rows_behind/stream?${thirdParams.toString()}`,
      { headers: authorized },
    )
    const thirdFrames = await readNdjsonFrames(third)
    const thirdMeta = thirdFrames[0] as DashboardStreamMetaFrame
    expect(thirdMeta.unchanged).toEqual(['chart'])
    expect(thirdMeta.widgets).toEqual([])

    await workspaceOf(engine).saveDashboard({
      id: 'chart_rows_behind',
      title: 'Chart Rows Behind',
      blocks: [
        {
          id: 'chart',
          title: 'Sales',
          type: 'bar',
          x: 'region',
          y: 'total',
          sql: 'with rows as (select region, amount from models.chart_orders) select region, category, sum(amount) as total from models.chart_orders group by 1, 2',
        },
      ],
    })
    const fourthParams = new URLSearchParams({
      known: JSON.stringify({ chart: secondMeta.cacheKeys.chart }),
    })
    const fourth = await fetch(
      `http://127.0.0.1:${server.port}/api/dashboards/chart_rows_behind/stream?${fourthParams.toString()}`,
      { headers: authorized },
    )
    const fourthFrames = await readNdjsonFrames(fourth)
    const fourthMeta = fourthFrames[0] as DashboardStreamMetaFrame
    expect(fourthMeta.unchanged).toEqual([])
    const standalone =
      fourthMeta.widgets.find((widget) => widget.id === 'chart') ??
      fourthFrames.find((frame): frame is DashboardStreamWidgetFrame => frame.type === 'widget')?.widget
    expect(standalone?.rowsBehind).toBe(false)
  })

  test('streams a dashboard scoped to upstream sources without loading unrelated workspace connectors', async () => {
    const engine = await demoEngine()
    const ws = workspaceOf(engine)
    await ws.saveConnectorSpec('unrelated_api', {
      id: 'unrelated_api',
      name: 'Unrelated API',
      description: 'Unused by this dashboard',
      version: '1.0.0',
      hosts: ['api.example.com'],
      baseUrl: 'https://api.example.com',
      config: [],
      streams: [],
    })
    await ws.saveSource({
      id: 'unrelated_source',
      name: 'Unrelated Source',
      connector: 'unrelated_api',
      config: {},
    })

    await ws.saveDashboard({
      id: 'sql_sales',
      title: 'SQL Sales',
      blocks: [
        {
          id: 'open_pipeline',
          title: 'Open pipeline',
          type: 'kpi',
          sql: 'select sum(amount) as value from models.deals where not is_closed',
        },
      ],
    })

    const server = serveTestEngine(engine)
    const warm = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/sql_sales/stream`, {
      headers: authorized,
    })
    await readNdjsonFrames(warm)

    const readConnectorIds: string[] = []
    const origSpec = ws.connectorSpec.bind(ws)
    ws.connectorSpec = async (id) => {
      readConnectorIds.push(id)
      return origSpec(id)
    }

    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/sql_sales/stream`, {
      headers: authorized,
    })
    const frames = await readNdjsonFrames(response)
    const meta = frames[0] as DashboardStreamMetaFrame

    expect(meta.type).toBe('meta')
    expect(meta.sources.map((source) => source.id)).toEqual(['demo'])
    expect(readConnectorIds).toEqual([])
  })
})
