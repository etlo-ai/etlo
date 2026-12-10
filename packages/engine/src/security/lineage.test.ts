import { afterEach, describe, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { LineageResult, ProjectLineageResult } from '../lineage/types.ts'
import { localAccessToken, mcpClient, outputOf } from '../mcp/mcp-fixtures.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  demoEngine,
  member,
  onceForAllTests,
  openTestEngine,
  owner,
  serveTestEngine,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi } from './fixtures.ts'

afterEach(cleanup)

const sharedDemo = onceForAllTests(() => demoEngine())

const SECRET = 'SUPERSECRETKEY123'

describe('lineage HTTP route and tool security', () => {
  test('every authenticated workspace role including viewer can read lineage', async () => {
    const engine = await sharedDemo()

    for (const principal of [viewer, member, admin, owner]) {
      const port = serveTestEngine(engine, 't', anyoneAs(principal)).port!
      const response = await fetch(
        `http://127.0.0.1:${port}/api/tables/${encodeURIComponent('models.deals')}/lineage?column=amount`,
        { headers: { authorization: 'Bearer t' } },
      )
      expect(response.status).toBe(200)
      const body = (await response.json()) as LineageResult
      expect(body.target).toEqual({ table: 'models.deals', tableKind: 'model', column: 'amount' })
      expect(body.upstream.projection).toEqual([
        { table: 'demo.deal', tableKind: 'source', column: 'amount', direct: true },
      ])

      const project = await fetch(`http://127.0.0.1:${port}/api/lineage`, {
        headers: { authorization: 'Bearer t' },
      })
      expect(project.status).toBe(200)
      const { tables } = (await project.json()) as ProjectLineageResult
      expect(tables.map((each) => each.target.table)).toContain('models.deals')
    }
  })

  test('secrets embedded in partial SQL do not leak in lineage responses', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi(SECRET)
    await engine.saveConnector(owner, spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: SECRET },
    })
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'leaky_star.sql'),
      `select * from unknown_${SECRET}.deals`,
    )
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'leaky_syntax.sql'),
      `select '${SECRET}' from where`,
    )
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'leaky_expr.sql'),
      `select '${SECRET}' as token_col`,
    )
    const port = serveTestEngine(engine, 't', anyoneAs(viewer)).port!

    for (const model of ['models.leaky_star', 'models.leaky_syntax']) {
      const response = await fetch(
        `http://127.0.0.1:${port}/api/tables/${encodeURIComponent(model)}/lineage`,
        { headers: { authorization: 'Bearer t' } },
      )
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text.toLowerCase()).not.toContain(SECRET.toLowerCase())
      const body = JSON.parse(text) as LineageResult
      expect(body.partial).toBe(true)
      expect(body.partialNodes).toHaveLength(1)
    }

    const exprResponse = await fetch(
      `http://127.0.0.1:${port}/api/tables/${encodeURIComponent('models.leaky_expr')}/lineage?column=token_col`,
      { headers: { authorization: 'Bearer t' } },
    )
    expect(exprResponse.status).toBe(200)
    const exprText = await exprResponse.text()
    expect(exprText.toLowerCase()).not.toContain(SECRET.toLowerCase())
    const exprBody = JSON.parse(exprText) as LineageResult
    expect(exprBody.expression).toContain('as token_col')

    const project = await fetch(`http://127.0.0.1:${port}/api/lineage`, {
      headers: { authorization: 'Bearer t' },
    })
    expect(project.status).toBe(200)
    const projectText = await project.text()
    expect(projectText.toLowerCase()).not.toContain(SECRET.toLowerCase())
    const partial = (JSON.parse(projectText) as ProjectLineageResult).tables.filter((each) => each.partial)
    expect(partial.map((each) => each.target.table)).toEqual(['models.leaky_star', 'models.leaky_syntax'])
  })
})

describe('get_lineage over the MCP server', () => {
  async function mcpClientOf(engine: Awaited<ReturnType<typeof demoEngine>>) {
    const { token } = await localAccessToken(engine)
    return mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)
  }

  test('refuses the internal sync schemas and never names an internal sync table in a lineage', async () => {
    const engine = await sharedDemo()
    const client = await mcpClientOf(engine)

    for (const table of [
      '_sync.stream_state',
      '_SYNC.stream_state',
      '"_sync_stage".deal',
      'wh._sync.source_state',
      'warehouse._sync.source_state',
      'WAREHOUSE."_sync_stage".deal',
    ]) {
      const result = await client.callTool({ name: 'get_lineage', arguments: { table } })
      expect({ table, isError: result.isError === true }).toEqual({ table, isError: true })
      expect(outputOf(result)).toContain('internal sync bookkeeping')
    }
    for (const table of [
      'demo.deal',
      'demo.owner',
      'demo.company',
      'models.deals',
      'models.monthly_revenue',
    ]) {
      const text = outputOf(await client.callTool({ name: 'get_lineage', arguments: { table } }))
      expect({ table, internal: /_sync(_stage)?\./i.test(text) }).toEqual({ table, internal: false })
    }
  })

  test('masks a saved secret in the SQL of a model it could not fully trace', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, keyApi(SECRET).spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: SECRET },
    })
    await writeFile(
      join(workspaceOf(engine).root, 'models', 'leaky_star.sql'),
      `select * from unknown_${SECRET}.deals`,
    )
    const client = await mcpClientOf(engine)

    const text = outputOf(
      await client.callTool({ name: 'get_lineage', arguments: { table: 'models.leaky_star' } }),
    )
    expect(text).toContain('partial')
    expect(text.toLowerCase()).not.toContain(SECRET.toLowerCase())
  })
})
