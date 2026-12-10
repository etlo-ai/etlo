import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  anyoneAs,
  cleanup,
  openTestEngine,
  owner,
  saveSourceSecrets,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'
import { syncReport } from '../sync/sync-report.ts'

afterEach(cleanup)

const SECRET = 'SUPERSECRETKEY123'

describe('masking when a connector file is broken or drops a secret field', () => {
  test("with a source's connector.json broken or missing its secret field, a widget's error still masks the saved secret", async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi(SECRET)
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await saveSourceSecrets(engine, 'keyed', { key: SECRET })
    await workspaceOf(engine).saveDashboard({
      id: 'leaky',
      title: 'Leaky',
      blocks: [{ id: 'leak', title: 'Leak', type: 'kpi', sql: `select '${SECRET}'::integer as value` }],
    })
    const connectorPath = join(workspaceOf(engine).root, 'connectors', 'keyed', 'connector.json')
    const served = serveTestEngine(engine, 't', anyoneAs(viewer))
    const getLeaky = () =>
      fetch(`http://127.0.0.1:${served.port}/api/dashboards/leaky`, {
        headers: { authorization: 'Bearer t' },
      })

    await writeFile(connectorPath, '{not valid json')
    const broken = (await (await getLeaky()).json()) as { widgets: { error: string | null }[] }
    expect(broken.widgets[0]!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(broken.widgets)).not.toContain(SECRET)

    const dropped = { ...spec(), config: [], auth: { type: 'none' } }
    await writeFile(connectorPath, JSON.stringify(dropped, null, 2))
    const afterDrop = (await (await getLeaky()).json()) as { widgets: { error: string | null }[] }
    expect(afterDrop.widgets[0]!.error).toContain("Could not convert string '***'")
    expect(JSON.stringify(afterDrop.widgets)).not.toContain(SECRET)
  })

  test('syncReport masks secret values appearing in stream errors', () => {
    const text = syncReport({
      connector: { id: 'shop', version: '1.0.0' },
      appVersion: '0.1.0',
      trace: null,
      secrets: { token: SECRET },
      run: {
        id: 'run-1',
        status: 'failed',
        error: `HTTP 404 from /nope?key=${SECRET}`,
        records: 0,
        startedBy: null,
        startedAt: '2026-11-07T10:00:00.000Z',
        finishedAt: '2026-11-07T10:01:00.000Z',
        streams: [
          {
            stream: 'broken',
            status: 'failed',
            error: `streams.broken: HTTP 404 from /nope?key=${SECRET}`,
            records: 0,
            pages: 0,
            seconds: 0,
          },
        ],
      },
    })
    expect(text).toContain('/nope?key=***')
    expect(text).not.toContain(SECRET)
  })
})
