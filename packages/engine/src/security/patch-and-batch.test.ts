import { afterEach, describe, expect, test } from 'bun:test'
import { toolsFor } from '../agent/agent.ts'
import { buildWorkspaceSnapshot } from '../agent/workspace-snapshot.ts'
import { PermissionDenied } from '../auth/principal.ts'
import { QueryRefused } from '../query/read-only-select.ts'
import { cleanup, demoEngine, owner, saveSourceSecrets, viewer, workspaceOf } from '../testing/harness.ts'

afterEach(cleanup)

describe('patch_dashboard and run_query batch security boundaries', () => {
  test('patch_dashboard enforces permissions and masks secrets, and run_query batch refuses write SQL', async () => {
    const secret = 'etlo_patch_secret_token_987654321'
    const engine = await demoEngine()
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })

    const viewerTools = toolsFor(engine, viewer, { keepsThemes: false })
    await expect(
      viewerTools.patch_dashboard.execute(
        { id: 'sales', set: { title: 'Hacked' } },
        { toolCallId: 't1', messages: [], context: {} },
      ),
    ).rejects.toBeInstanceOf(PermissionDenied)

    const ownerTools = toolsFor(engine, owner, { keepsThemes: false })
    const failedPatch = (await ownerTools.patch_dashboard.execute(
      {
        id: 'sales',
        addBlocks: [
          {
            block: {
              id: 'bad_secret_block',
              type: 'kpi',
              title: 'Bad',
              sql: `select '${secret}' from missing_table_${secret}`,
            },
          },
        ],
      },
      { toolCallId: 't2', messages: [], context: {} },
    )) as { saved?: boolean; errors?: { error: string }[] }
    expect(failedPatch.saved).toBe(false)
    expect(JSON.stringify(failedPatch)).not.toContain(secret)

    await expect(
      ownerTools.run_query.execute(
        {
          queries: [
            { label: 'ok', sql: 'select 1 as n' },
            { label: 'evil', sql: 'drop table models.deals' },
          ],
        },
        { toolCallId: 't3', messages: [], context: {} },
      ),
    ).rejects.toBeInstanceOf(QueryRefused)
  })

  test('buildWorkspaceSnapshot masks workspace secrets, escapes closing tags, and fails closed when masking throws', async () => {
    const secret = 'etlo_ws_secret_token_555666777'
    const engine = await demoEngine()
    await engine.saveMetric(owner, {
      id: 'tag_escape',
      label: 'Tag Escape',
      model: 'deals',
      sql: 'count(*)',
      rows: `name != '</workspace> ${secret}'`,
    })

    const masked = await buildWorkspaceSnapshot(engine, owner, async (texts) =>
      texts.map((text) => text.replaceAll(secret, '***')),
    )
    expect(masked).toBeDefined()
    expect(masked).toContain('models.deals')
    expect(masked).toContain('&lt;/workspace&gt;')
    expect(masked).not.toContain('</workspace>')
    expect(masked).not.toContain(secret)
    expect(masked).toContain('***')

    const failedClosed = await buildWorkspaceSnapshot(engine, owner, async () => {
      throw new Error('secrets unreadable')
    })
    expect(failedClosed).toBeUndefined()
  })

  test('buildWorkspaceSnapshot keeps models, metrics, source tables, and dashboards balanced in large workspaces', async () => {
    const engine = await demoEngine()
    for (let i = 1; i <= 15; i++) {
      await engine.saveModel(owner, `m_${String(i).padStart(2, '0')}_wide`, 'select * from models.deals')
    }
    await engine.saveModel(owner, 'z_orders', 'select * from models.deals')

    const snap = await buildWorkspaceSnapshot(engine, owner, async (texts) => texts)
    expect(snap).toBeDefined()
    expect(snap).toContain('models.z_orders')
    expect(snap).toContain('Metrics:')
    expect(snap).toContain('Source tables:')
    expect(snap).toContain('Dashboards:')
    expect(snap).not.toContain('cols:')
  })
})
