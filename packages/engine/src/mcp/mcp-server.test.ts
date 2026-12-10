import { afterEach, describe, expect, test } from 'bun:test'
import { parseTimezone } from '@etlo/calendar'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  cleanup,
  demoEngine,
  openTestEngine,
  owner,
  serveTestEngine,
  serveTestWorkspaces,
  workspaceOf,
} from '../testing/harness.ts'
import { MAX_MCP_INSTRUCTIONS_CHARS, mcpServerInstructions } from './instructions.ts'
import { initializeStatus, jsonOutputOf, localAccessToken, mcpClient } from './mcp-fixtures.ts'

afterEach(cleanup)

interface WorkspaceContext {
  timezone: string
  projectContext: string | null
  projectContextError?: string
  sources: { id: string; state: { kind: string }; connector: string }[]
  models: { name: string; description?: string; firstLine?: string }[]
  dashboards: { id: string; blocks: { id: string; type: string }[] }[]
}

interface TableList {
  tables: {
    table: string
    kind: 'source' | 'model'
    rows: number | null
    columns: string[]
    sourceId?: string
    stream?: string | null
    streamHealth?: string | null
    lastSucceededAt?: string | null
  }[]
}

interface SyncStatus {
  sources: {
    id: string
    state: { kind: string }
    streamHealth: { stream: string; health: string }[]
    tables: { table: string; rows: number | null; lastSucceededAt: string | null }[]
  }[]
}

describe('the MCP server, reached by an outside client with an access token', () => {
  test('initialize carries the project timezone and the SQL dialect rules, and only the read-only tools are listed', async () => {
    const engine = await openTestEngine({ projectTimezone: 'Europe/Berlin' })
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const instructions = client.getInstructions() ?? ''
    expect(instructions).toContain('Europe/Berlin')
    for (const rule of ['DuckDB', 'lambda x:', '_deleted', '__current', 'local_time(', 'widgets']) {
      expect(instructions).toContain(rule)
    }
    const { tools } = await client.listTools()
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'get_dashboard',
      'get_lineage',
      'get_model',
      'get_workspace_context',
      'list_metrics',
      'list_tables',
      'query_metric',
      'query_widget',
      'run_query',
      'sync_status',
    ])
    for (const tool of ['get_model', 'get_dashboard', 'query_widget', 'get_lineage', 'run_query']) {
      expect(instructions).toContain(tool)
    }
    expect(instructions).toContain('Read its trust envelope before quoting a number')
    expect(instructions).toContain('projectContext')
    expect(instructions.length).toBeLessThanOrEqual(MAX_MCP_INSTRUCTIONS_CHARS)
  })

  test('MCP server instructions stay strictly within the 4,096-character client budget even for long timezones', () => {
    const longest = parseTimezone('America/Argentina/ComodRivadavia')!
    const instructions = mcpServerInstructions(longest)
    expect(MAX_MCP_INSTRUCTIONS_CHARS).toBe(4096)
    expect(instructions.length).toBeLessThanOrEqual(4096)
    expect(instructions).toContain('America/Argentina/ComodRivadavia')
    expect(instructions).toContain('projectContext')
  })

  test('get_workspace_context returns projectContext read-only when present, null when missing, and surfaces problems without breaking', async () => {
    const engine = await openTestEngine({ blank: false })
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const seeded = jsonOutputOf(
      await client.callTool({ name: 'get_workspace_context', arguments: {} }),
    ) as WorkspaceContext
    expect(seeded.projectContext).toContain('Won revenue')
    expect(seeded.projectContextError).toBeUndefined()

    await engine.saveProjectContext(owner, '')
    const empty = jsonOutputOf(
      await client.callTool({ name: 'get_workspace_context', arguments: {} }),
    ) as WorkspaceContext
    expect(empty.projectContext).toBeNull()
    expect(empty.projectContextError).toBeUndefined()

    const rules = '# Domain rules\n- Exclude internal test accounts.\n'
    await engine.saveProjectContext(owner, rules)
    const filled = jsonOutputOf(
      await client.callTool({ name: 'get_workspace_context', arguments: {} }),
    ) as WorkspaceContext
    expect(filled.projectContext).toBe(rules)
    expect(filled.projectContextError).toBeUndefined()

    await writeFile(join(workspaceOf(engine).root, 'context.md'), 'x'.repeat(8193))
    const oversized = jsonOutputOf(
      await client.callTool({ name: 'get_workspace_context', arguments: {} }),
    ) as WorkspaceContext
    expect(oversized.projectContext).toBeNull()
    expect(oversized.projectContextError).toMatch(/8,192|8 KB/)
  })

  test('get_workspace_context, list_tables and sync_status describe the synced demo workspace', async () => {
    const engine = await demoEngine()
    const { token } = await localAccessToken(engine)
    const client = await mcpClient(new URL('/mcp', serveTestEngine(engine).url), token)

    const context = jsonOutputOf(
      await client.callTool({ name: 'get_workspace_context', arguments: {} }),
    ) as WorkspaceContext
    expect(context.timezone).toBe((await engine.projectTimezone(owner)).timezone)
    expect(context.sources).toContainEqual(
      expect.objectContaining({ id: 'demo', state: expect.objectContaining({ kind: 'synced' }) }),
    )
    expect(context.models.map((model) => model.name)).toContain('deals')
    expect(context.dashboards.map((dashboard) => dashboard.id)).toContain('sales')

    const { tables } = jsonOutputOf(
      await client.callTool({ name: 'list_tables', arguments: {} }),
    ) as TableList
    const deal = tables.find((table) => table.table === 'demo.deal')
    expect(deal).toMatchObject({ kind: 'source', sourceId: 'demo', stream: 'deal', streamHealth: 'fresh' })
    expect(deal?.rows).toBeGreaterThan(0)
    expect(deal?.columns).toContainEqual(expect.stringMatching(/^_synced_at /))
    expect(deal?.columns).not.toContainEqual(expect.stringMatching(/^_deleted /))
    expect(Date.parse(deal?.lastSucceededAt ?? '')).not.toBeNaN()
    expect(tables.find((table) => table.table === 'models.deals')).toMatchObject({ kind: 'model' })
    const onlyModels = jsonOutputOf(
      await client.callTool({ name: 'list_tables', arguments: { schema: 'models' } }),
    ) as TableList
    expect(onlyModels.tables.map((table) => table.kind)).toEqual(onlyModels.tables.map(() => 'model'))

    const status = jsonOutputOf(
      await client.callTool({ name: 'sync_status', arguments: { sourceId: 'demo' } }),
    ) as SyncStatus
    expect(status.sources.map((source) => source.id)).toEqual(['demo'])
    expect(status.sources[0]?.state.kind).toBe('synced')
    expect(status.sources[0]?.streamHealth).toContainEqual(
      expect.objectContaining({ stream: 'deal', health: 'fresh' }),
    )
    const unknown = await client.callTool({ name: 'sync_status', arguments: { sourceId: 'nope' } })
    expect(unknown.isError).toBe(true)
  })

  test('a successful call marks the access token used, and revoking it refuses the very next request', async () => {
    const engine = await openTestEngine()
    const created = await localAccessToken(engine)
    const url = new URL('/mcp', serveTestEngine(engine).url)
    const client = await mcpClient(url, created.token)
    await client.callTool({ name: 'sync_status', arguments: {} })

    const [listed] = (await engine.accessTokenList(owner)).accessTokens
    expect(Date.parse(listed?.lastUsedAt ?? '')).not.toBeNaN()

    await engine.revokeAccessToken(owner, created.id)
    expect(await initializeStatus(url.href, { authorization: `Bearer ${created.token}` })).toBe(401)
    await expect(client.callTool({ name: 'sync_status', arguments: {} })).rejects.toThrow()
  })

  test("an access token answers only on its own workspace's MCP server", async () => {
    const a = await openTestEngine()
    const b = await openTestEngine()
    const { token } = await localAccessToken(a)
    const engines = new Map([
      ['a', a],
      ['b', b],
    ])
    const server = serveTestWorkspaces({ engines, defaultId: 'a' })
    const authorization = `Bearer ${token}`

    expect(await initializeStatus(`${server.url.origin}/w/b/mcp`, { authorization })).toBe(401)
    expect(await initializeStatus(`${server.url.origin}/w/a/mcp`, { authorization })).toBe(200)
    expect(await initializeStatus(`${server.url.origin}/mcp`, { authorization })).toBe(200)
  })
})
