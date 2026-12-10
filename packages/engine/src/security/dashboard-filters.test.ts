import { afterEach, describe, expect, test } from 'bun:test'
import {
  anyoneAs,
  cleanup,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { APP_SECRET_SCOPE } from '../workspace/secrets.ts'

afterEach(cleanup)

function caller(port: number) {
  return (method: string, path: string, body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
}

describe('dashboard filter security probes', () => {
  test("an app secret quoted by a select filter's options error comes back masked to a viewer", async () => {
    const APP_SECRET = 'ANTHROPIC_FILTER_OPT_SECRET_99'
    const engine = await openTestEngine({ blank: false })
    await engine['options'].secrets.set(APP_SECRET_SCOPE, 'anthropicApiKey', APP_SECRET)
    await workspaceOf(engine).saveDashboard({
      id: 'leaky_app',
      title: 'Leaky App',
      filters: [
        { id: 'leak', label: 'Leak', type: 'select', options: `select '${APP_SECRET}'::integer as value` },
      ],
      blocks: [],
    })
    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const read = await request('GET', '/api/dashboards/leaky_app/filter-options')
    const options = (await read.json()) as Record<string, { error: string | null }>
    expect(options.leak!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(options)).not.toContain(APP_SECRET)
  })

  test('metric widgets refuse cross-type operators, multi-exclude on single-select, and arbitrary/prototype ops', async () => {
    const engine = await openTestEngine()
    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, date '2026-03-10', 'EMEA', 'Acme', 100),
        (2, date '2026-03-11', 'APAC', 'Beta', 200)
      ) t(id, created_at, region, customer, amount)`,
      {
        timeColumn: 'created_at',
        dimensions: {
          region: { column: 'region' },
          customer: { column: 'customer' },
          amount: { column: 'amount' },
        },
      },
    )
    await engine.saveMetric(owner, {
      id: 'order_total',
      label: 'Order total',
      model: 'orders',
      sql: 'sum(amount)',
    })
    const saved = await engine.saveDashboard(owner, {
      id: 'metric_sec',
      title: 'Metric Sec',
      filters: [
        { id: 'region', label: 'Region', type: 'select', options: ['EMEA', 'APAC'] },
        { id: 'customer', label: 'Customer', type: 'text' },
        { id: 'amount', label: 'Amount', type: 'number' },
      ],
      blocks: [{ id: 'total', title: 'Total', type: 'kpi', metric: 'order_total' }],
    })
    expect(saved.result.saved).toBe(true)

    const request = caller(serveTestEngine(engine, 't', anyoneAs(viewer)).port!)

    const crossTypeCases: [string, Record<string, unknown>, RegExp][] = [
      ['text op on number filter', { amount: { op: 'contains', value: '10' } }, /unknown number operator/i],
      ['number op on text filter', { customer: { op: 'gte', value: 10 } }, /unknown text operator/i],
      ['condition on select filter', { region: { op: 'is', value: 'EMEA' } }, /expected a value/i],
      ['multi-exclude on single select', { region: { exclude: ['EMEA', 'APAC'] } }, /only one value/i],
    ]
    for (const [label, payload, pattern] of crossTypeCases) {
      const qs = encodeURIComponent(JSON.stringify(payload))
      const res = await request('GET', `/api/dashboards/metric_sec?filters=${qs}`)
      expect(res.status, label).toBe(200)
      const body = (await res.json()) as {
        widgets: { id: string; error: string | null }[]
        filterProblems: Record<string, string>
      }
      expect(body.widgets[0]?.error, label).toMatch(pattern)
      expect(Object.values(body.filterProblems).join(' '), label).toMatch(pattern)
    }

    for (const payload of [
      { amount: { op: 'toString', value: 10 } },
      { customer: { op: 'toString', value: 'x' } },
      { amount: { op: 'typo', value: 10 } },
    ]) {
      const qs = encodeURIComponent(JSON.stringify(payload))
      expect((await request('GET', `/api/dashboards/metric_sec?filters=${qs}`)).status).toBe(400)
      const direct = await engine.dashboard(viewer, 'metric_sec', payload as never)
      expect(direct.widgets[0]?.error).toMatch(/unknown (number|text) operator/i)
    }
  })
})
