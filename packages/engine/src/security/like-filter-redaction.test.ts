import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

describe('LIKE-escaped text filters never leak secrets or MCP access tokens in returned SQL', () => {
  test('dashboard, widgetSql, and explore mask sk_live_* and etlo_mcp_* in contains/does_not_contain/starts_with filters', async () => {
    const secret = 'sk_live_999888777'
    const mcpToken = 'etlo_mcp_AbCdEfGh123456'
    const engine = await openTestEngine({ blank: true, allowPrivateNetwork: true })
    await engine.saveConnector(owner, keyApi(secret).spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: secret },
    })
    await engine.saveModel(owner, 'deals', "select 1 as id, 'EMEA' as region, 100 as amount")
    const saved = await engine.saveDashboard(owner, {
      id: 'like_sec',
      title: 'Like Sec',
      filters: [{ id: 'region', label: 'Region', type: 'text' }],
      blocks: [
        {
          id: 'deals',
          title: 'Deals',
          type: 'table',
          sql: 'select id, region, amount from models.deals where true [[and {{region: region}}]]',
        },
      ],
    })
    expect(saved.result.saved).toBe(true)

    for (const value of [secret, mcpToken]) {
      for (const op of ['contains', 'does_not_contain', 'starts_with'] as const) {
        const filterValues = { region: { op, value } }
        const view = await engine.dashboard(viewer, 'like_sec', filterValues)
        const widgetSql = await engine.widgetSql(viewer, 'like_sec', 'deals', filterValues)
        const explored = await engine.explore(viewer, 'like_sec', {
          widgetId: 'deals',
          filters: filterValues,
        })
        const payloads = [JSON.stringify(view), widgetSql.sql, JSON.stringify(explored)]
        for (const payload of payloads) {
          expect(payload).not.toContain(value)
          expect(payload).not.toContain(value.replaceAll('_', '\\_'))
          expect(payload).not.toContain(value.replaceAll('_', '\\\\_'))
        }
        expect(widgetSql.sql).toContain('***')
      }
    }
  })
})
