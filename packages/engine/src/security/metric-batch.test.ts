import { afterEach, describe, expect, test } from 'bun:test'
import {
  anyoneAs,
  cleanup,
  duckdbOf,
  openTestEngine,
  owner,
  saveSourceSecrets,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

async function engineWithMetricModel() {
  const engine = await openTestEngine({ blank: true })
  await duckdbOf(engine).write((conn) =>
    conn.run(
      `create schema raw;
       create table raw.deals (id integer, amount double, is_won boolean, region varchar, closed_at date);
       insert into raw.deals values
         (1, 100, true, 'EMEA', date '2026-01-10'),
         (2, 200, true, 'NA', date '2026-01-20');`,
    ),
  )
  await engine.saveModel(owner, 'deals', 'select id, amount, is_won, region, closed_at from raw.deals', {
    timeColumn: 'closed_at',
    dimensions: { region: { label: 'Region' } },
  })
  return engine
}

describe('POST /api/metrics/query-batch security boundaries', () => {
  test('requires auth, enforces batch limit, and isolates per-item refusals for viewer', async () => {
    const engine = await engineWithMetricModel()
    await engine.saveMetric(owner, {
      id: 'won_revenue',
      label: 'Won revenue',
      model: 'deals',
      sql: 'sum(amount)',
      rows: 'is_won',
    })
    const server = serveTestEngine(engine, 't', anyoneAs(viewer))

    const unauth = await fetch(`http://127.0.0.1:${server.port}/api/metrics/query-batch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries: [{ metric: 'won_revenue' }] }),
    })
    expect(unauth.status).toBe(401)

    const oversized = await fetch(`http://127.0.0.1:${server.port}/api/metrics/query-batch`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({
        queries: Array.from({ length: 101 }, () => ({ metric: 'won_revenue' })),
      }),
    })
    expect(oversized.status).toBe(400)

    const mixed = await fetch(`http://127.0.0.1:${server.port}/api/metrics/query-batch`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({
        queries: [
          { metric: 'won_revenue', period: 'all_time', grain: null },
          { metric: 'no_such_metric', period: 'all_time', grain: null },
        ],
      }),
    })
    expect(mixed.status).toBe(200)
    const body = (await mixed.json()) as {
      results: (
        | { ok: true; result: { rows: Record<string, unknown>[] } }
        | { ok: false; error: string; status: number }
      )[]
    }
    expect(body.results).toHaveLength(2)
    expect(body.results[0]).toMatchObject({ ok: true, result: { rows: [{ value: 300 }] } })
    expect(body.results[1]).toMatchObject({ ok: false, status: 400 })
  })

  test('redacts workspace secrets echoed inside per-item batch refusal errors', async () => {
    const secret = 'etlo_batch_item_secret_554433'
    const engine = await engineWithMetricModel()
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })
    const server = serveTestEngine(engine, 't', anyoneAs(viewer))

    const res = await fetch(`http://127.0.0.1:${server.port}/api/metrics/query-batch`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ queries: [{ metric: `missing_${secret}`, period: 'all_time', grain: null }] }),
    })
    expect(res.status).toBe(200)
    const text = await res.text()
    expect(text).not.toContain(secret)
    expect(text).toContain('***')
  })
})
