import { chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { BUILT_IN_THEMES } from '@etlo/theme'
import { afterEach, describe, expect, test } from 'bun:test'
import { agentToolNames, toolsFor } from '../agent/agent.ts'
import { scriptedModel, step, toolOutput, user } from '../agent/agent-fixtures.ts'
import type { DraftScope } from '../agent/editor-tools.ts'
import { readGuideTopic } from '../agent/guide-tools.ts'
import { SYNCING_GUIDE } from '../agent/sync-tools.ts'
import { THEMES_GUIDE, type ThemesInUse } from '../agent/theme-tools.ts'
import { PermissionDenied, type Principal } from '../auth/principal.ts'
import { explainReadOnlySelect } from '../dashboards/sql-lint/index.ts'
import type { Engine } from '../engine.ts'
import { QueryRefused } from '../query/read-only-select.ts'
import {
  admin,
  cleanup,
  demoEngine,
  duckdbOf,
  member,
  openTestEngine,
  owner,
  saveSourceSecrets,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

async function converseAs(
  engine: Engine,
  principal: Principal,
  request: Parameters<Engine['streamAgentTurn']>[1],
) {
  const turn = await engine.streamAgentTurn(principal, request)
  await Array.fromAsync(turn.stream)
  await turn.ended
}

const MEMBER_TOOLS = [
  'list_tables',
  'run_query',
  'get_project',
  'get_dashboard',
  'get_model',
  'get_lineage',
  'list_metrics',
  'query_metric',
  'save_metric',
  'delete_metric',
  'save_model',
  'save_models',
  'delete_model',
  'save_dashboard',
  'patch_dashboard',
  'delete_dashboard',
  'save_dashboard_folder',
  'move_dashboard_to_folder',
  'delete_dashboard_folder',
  'save_project_context',
  'verify_query_rewrite',
  'read_url',
  'get_connector',
  'get_stream',
  'sync_status',
  'sync_history',
] as const

const MANAGE_ONLY_TOOLS = [
  'open_site',
  'wait_for_sign_in',
  'go_to_page',
  'click_on_page',
  'scroll_page',
  'list_requests',
  'read_response',
  'read_page',
  'search_community',
  'connector_reference',
  'save_connector',
  'save_stream',
  'remove_stream',
  'test_connector',
  'delete_connector',
  'add_source',
  'list_source_tables',
  'set_table_cursor',
  'set_source_streams',
  'delete_source',
  'sync_source',
  'sync_trace',
  'stop_sync',
] as const

const DRAFT_ONLY_TOOLS = [
  'get_draft',
  'add_block',
  'update_block',
  'move_block',
  'remove_block',
  'set_dashboard',
  'set_filter',
  'remove_filter',
] as const

const THEME_ONLY_TOOLS = ['theme_reference', 'propose_theme'] as const

const GUIDE_TOOLS = ['read_guide'] as const

const DRAFT_READ_TOOLS = [
  'list_tables',
  'run_query',
  'get_model',
  'get_lineage',
  'list_metrics',
  'query_metric',
] as const

const fakeDraft: DraftScope = {
  dashboardId: 'sales',
  turnId: 'turn-1',
}

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const IN_CLAY: ThemesInUse = { appearance: 'light', light: CLAY, dark: CLAY }

describe('agent tool registration and role/scope boundaries', () => {
  test('every registered agent tool is classified in the explicit security matrix', () => {
    const registered = agentToolNames().sort()
    const classified = [
      ...MEMBER_TOOLS,
      ...MANAGE_ONLY_TOOLS,
      ...DRAFT_ONLY_TOOLS,
      ...THEME_ONLY_TOOLS,
      ...GUIDE_TOOLS,
    ].sort()
    expect(registered).toEqual(classified)
  })

  test('members never receive manage-only, draft-only, or ungranted theme/guide tools', async () => {
    const engine = await openTestEngine()
    const memberNames = Object.keys(toolsFor(engine, member, { keepsThemes: false })).sort()
    expect(memberNames).toEqual([...MEMBER_TOOLS].sort())

    const adminNames = Object.keys(toolsFor(engine, admin, { keepsThemes: false })).sort()
    expect(adminNames).toEqual([...MEMBER_TOOLS, ...MANAGE_ONLY_TOOLS, ...GUIDE_TOOLS].sort())
  })

  test('draft scope exposes only read helpers and draft tools, and theme/guide tools follow active capabilities', async () => {
    const engine = await openTestEngine()
    const draftNames = Object.keys(toolsFor(engine, owner, { draft: fakeDraft, keepsThemes: false })).sort()
    expect(draftNames).toEqual([...DRAFT_READ_TOOLS, ...DRAFT_ONLY_TOOLS].sort())

    const themedMemberNames = Object.keys(toolsFor(engine, member, { keepsThemes: true })).sort()
    expect(themedMemberNames).toEqual([...MEMBER_TOOLS, ...THEME_ONLY_TOOLS, ...GUIDE_TOOLS].sort())

    const themedDraftNames = Object.keys(
      toolsFor(engine, member, { draft: fakeDraft, keepsThemes: true }),
    ).sort()
    expect(themedDraftNames).toEqual(
      [...DRAFT_READ_TOOLS, ...DRAFT_ONLY_TOOLS, ...THEME_ONLY_TOOLS, ...GUIDE_TOOLS].sort(),
    )
  })
})

describe('read_guide topic authorization and refusal cases', () => {
  test('member without themes is never offered read_guide and calling it is refused', async () => {
    const { model, prompts } = scriptedModel([
      step({ tool: 'read_guide', input: { topic: 'syncing' } }),
      step({ text: 'No guide.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converseAs(engine, member, { messages: [user('Read the syncing guide')] })

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain("unavailable tool 'read_guide'")
    expect(transcript).not.toContain(SYNCING_GUIDE)
  })

  test('member with themes can read themes guide but is refused syncing and unknown topics', async () => {
    const { model, prompts } = scriptedModel([
      step({ tool: 'read_guide', input: { topic: 'syncing' } }),
      step({ tool: 'read_guide', input: { topic: '../secrets' } }),
      step({ tool: 'read_guide', input: { topic: 'themes' } }),
      step({ text: 'Got themes only.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converseAs(engine, member, {
      themes: IN_CLAY,
      messages: [user('Try all guide topics')],
    })

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).not.toContain(SYNCING_GUIDE)
    expect(toolOutput(prompts[1], 'read_guide').type).toBe('error-text')
    expect(toolOutput(prompts[2], 'read_guide').type).toBe('error-text')
    expect(toolOutput(prompts[3], 'read_guide')).toEqual({
      type: 'json',
      value: { topic: 'themes', text: THEMES_GUIDE },
    })
  })

  test('owner without themes can read syncing guide but is refused themes and unknown topics', async () => {
    const { model, prompts } = scriptedModel([
      step({ tool: 'read_guide', input: { topic: 'themes' } }),
      step({ tool: 'read_guide', input: { topic: 'unknown' } }),
      step({ tool: 'read_guide', input: { topic: 'syncing' } }),
      step({ text: 'Got syncing only.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })

    await converseAs(engine, owner, { messages: [user('Try syncing and themes')] })

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).not.toContain(THEMES_GUIDE)
    expect(toolOutput(prompts[1], 'read_guide').type).toBe('error-text')
    expect(toolOutput(prompts[2], 'read_guide').type).toBe('error-text')
    expect(toolOutput(prompts[3], 'read_guide')).toEqual({
      type: 'json',
      value: { topic: 'syncing', text: SYNCING_GUIDE },
    })
  })

  test('editor without themes refuses read_guide; editor with themes allows only themes', async () => {
    const { model: plainModel, prompts: plainPrompts } = scriptedModel([
      step({ tool: 'read_guide', input: { topic: 'syncing' } }),
      step({ text: 'Unavailable.' }),
    ])
    const plainEngine = await demoEngine({ languageModel: async () => plainModel })
    await converseAs(plainEngine, owner, {
      dashboardId: 'sales',
      editor: {},
      messages: [user('Read syncing guide')],
    })
    expect(JSON.stringify(plainPrompts.at(-1))).toContain("unavailable tool 'read_guide'")

    const { model: themedModel, prompts: themedPrompts } = scriptedModel([
      step({ tool: 'read_guide', input: { topic: 'syncing' } }),
      step({ tool: 'read_guide', input: { topic: 'themes' } }),
      step({ text: 'Themes only.' }),
    ])
    const themedEngine = await demoEngine({ languageModel: async () => themedModel })
    await converseAs(themedEngine, owner, {
      dashboardId: 'sales',
      editor: {},
      themes: IN_CLAY,
      messages: [user('Read guides in editor')],
    })
    expect(toolOutput(themedPrompts[1], 'read_guide').type).toBe('error-text')
    expect(JSON.stringify(themedPrompts.at(-1))).not.toContain(SYNCING_GUIDE)
    expect(toolOutput(themedPrompts[2], 'read_guide')).toEqual({
      type: 'json',
      value: { topic: 'themes', text: THEMES_GUIDE },
    })
  })

  test('readGuideTopic refuses unauthorized or unknown topics directly (defense in depth)', () => {
    expect(() => readGuideTopic('syncing', [])).toThrow('Available topics: none')
    expect(() => readGuideTopic('syncing', ['themes'])).toThrow('Available topics: themes')
    expect(() => readGuideTopic('themes', ['syncing'])).toThrow('Available topics: syncing')
    expect(() => readGuideTopic('unknown', ['syncing', 'themes'])).toThrow(
      'Available topics: syncing, themes',
    )
  })
})

describe('sql-lint read-only, secret masking, and permission boundaries', () => {
  test('explainReadOnlySelect refuses non-SELECT, multi-statement, and external-access SQL without executing it', async () => {
    const engine = await openTestEngine({ blank: true })
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run(
        'create schema raw; create table raw.keep (id integer); insert into raw.keep values (1);',
      )
    })

    for (const sql of [
      'drop table raw.keep',
      "copy raw.keep to '/tmp/etlo-should-not-write.csv'",
      'select 1; drop table raw.keep',
      "select * from read_csv('/etc/hosts')",
    ]) {
      expect(await explainReadOnlySelect(db, sql)).toBeNull()
    }

    const rows = await db.rows<{ id: number }>('select id from raw.keep')
    expect(rows).toEqual([{ id: 1 }])
  })

  test('lintWarnings masks saved workspace secrets and fails closed when secret metadata is unreadable', async () => {
    const secret = 'etlo_live_secret_token_987654321'
    const engine = await openTestEngine({ blank: true })
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run(
        "create schema raw; create table raw.events (id integer, created_at timestamp); insert into raw.events values (1, timestamp '2025-01-01 00:00:00');",
      )
    })
    await engine.saveModel(owner, 'events', 'select id, created_at from raw.events')
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })

    const warnings = await engine.lintWidgetBlock(
      owner,
      { id: 'board', title: 'Board', blocks: [] },
      {
        id: `w_${secret}`,
        title: 'Events',
        type: 'kpi',
        sql: 'select count(*) as value from models.events where created_at >= now() - interval 1 day',
      },
    )
    expect(warnings).toHaveLength(1)
    expect(JSON.stringify(warnings)).not.toContain(secret)
    expect(warnings[0]?.where).toContain('***')

    const filterSecretWarnings = await engine.lintDashboard(owner, {
      id: 'board',
      title: 'Board',
      filters: [{ id: 'region', label: 'Region', type: 'select', default: { exclude: [secret] } }],
      blocks: [
        {
          id: 'global_kpi',
          title: 'Global',
          type: 'kpi',
          sql: 'select count(*) as value from models.events',
          ignoresFilters: true,
        },
      ],
    })
    expect(filterSecretWarnings.map((w) => w.code)).toContain('ignores-filters-keeps-defaults')
    expect(JSON.stringify(filterSecretWarnings)).not.toContain(secret)

    const { model: readModel, prompts: readPrompts } = scriptedModel([
      step({ tool: 'get_dashboard', input: { id: 'secret_board' } }),
      step({ text: 'Done.' }),
    ])
    const maskedEngine = await openTestEngine({ blank: true, languageModel: async () => readModel })
    await duckdbOf(maskedEngine).write(async (conn) => {
      await conn.run(
        "create schema raw; create table raw.events (id integer, created_at timestamp); insert into raw.events values (1, timestamp '2025-01-01 00:00:00');",
      )
    })
    await maskedEngine.saveModel(owner, 'events', 'select id, created_at from raw.events')
    await workspaceOf(maskedEngine).saveSource({
      id: 'billing',
      name: 'Billing',
      connector: 'demo',
      config: {},
    })
    await saveSourceSecrets(maskedEngine, 'billing', { apiKey: secret })
    await maskedEngine.saveDashboard(owner, {
      id: 'secret_board',
      title: 'Board',
      filters: [],
      blocks: [
        {
          id: `w_${secret}`,
          title: 'Events',
          type: 'kpi',
          sql: 'select count(*) as value from models.events where created_at >= now() - interval 1 day',
        },
      ],
    })
    await converseAs(maskedEngine, owner, { messages: [user('Inspect secret_board')] })
    const dashOut = toolOutput(readPrompts[1], 'get_dashboard').value as {
      lintWarnings?: { where: string }[]
    }
    expect(dashOut.lintWarnings).toHaveLength(1)
    expect(JSON.stringify(dashOut.lintWarnings)).not.toContain(secret)
    expect(dashOut.lintWarnings?.[0]?.where).toContain('***')

    const exploreWarnings = await maskedEngine.lintDashboard(
      owner,
      {
        id: 'secret_board',
        title: 'Board',
        filters: [],
        blocks: [
          {
            id: `w_${secret}`,
            title: 'Secret chart',
            type: 'bar',
            x: 'id',
            y: 'n',
            sql: 'select id, count(*) as n from models.events group by 1',
          },
        ],
      },
      { touchedWidgetIds: new Set([`w_${secret}`]) },
    )
    expect(exploreWarnings.some((w) => w.code === 'missing-explore-rows')).toBe(true)
    expect(JSON.stringify(exploreWarnings)).not.toContain(secret)
    expect(JSON.stringify(exploreWarnings)).toContain('***')

    const sourcesDir = join(engine.root, 'sources')
    await chmod(sourcesDir, 0o000)
    try {
      const failedClosed = await engine.lintWidgetBlock(
        owner,
        { id: 'board', title: 'Board', blocks: [] },
        {
          id: `w_${secret}`,
          title: 'Events',
          type: 'kpi',
          sql: 'select count(*) as value from models.events where created_at >= now() - interval 1 day',
        },
      )
      expect(failedClosed).toEqual([])
    } finally {
      await chmod(sourcesDir, 0o755)
    }
  })

  test('lintDraftBlock and lintDraftDashboard refuse viewer principals with PermissionDenied', async () => {
    const engine = await demoEngine()
    await expect(engine.lintDraftBlock(viewer, 'sales', 'any')).rejects.toBeInstanceOf(PermissionDenied)
    await expect(engine.lintDraftDashboard(viewer, 'sales')).rejects.toBeInstanceOf(PermissionDenied)
  })

  test('lintAdHocSql, profileSql, and verifyQueryRewrite refuse non-SELECT/forbidden SQL and mask secrets', async () => {
    const secret = 'etlo_diag_secret_token_123456789'
    const engine = await openTestEngine({ blank: true })
    const db = duckdbOf(engine)
    await db.write(async (conn) => {
      await conn.run(
        `create schema raw; create table raw.keep (id integer, label varchar); insert into raw.keep values (1, 'ok'), (2, '${secret}');`,
      )
    })
    await engine.saveModel(owner, 'keep', 'select id, label from raw.keep')
    await workspaceOf(engine).saveSource({ id: 'billing', name: 'Billing', connector: 'demo', config: {} })
    await saveSourceSecrets(engine, 'billing', { apiKey: secret })

    for (const sql of [
      'drop table raw.keep',
      "copy raw.keep to '/tmp/etlo-no.csv'",
      'select 1; drop table raw.keep',
      "select * from read_csv('/etc/hosts')",
      'select * from _sync.stream_state',
      'select * from information_schema.tables',
    ]) {
      await expect(engine.lintAdHocSql(owner, sql)).rejects.toBeInstanceOf(QueryRefused)
      await expect(engine.profileSql(owner, sql)).rejects.toBeInstanceOf(QueryRefused)
      await expect(engine.verifyQueryRewrite(owner, 'select 1', sql)).rejects.toBeInstanceOf(QueryRefused)
      await expect(engine.verifyQueryRewrite(owner, sql, 'select 1')).rejects.toBeInstanceOf(QueryRefused)
    }

    const typoWarnings = await engine.lintAdHocSql(owner, 'select id from models.kee')
    expect(typoWarnings.map((w) => w.code)).toContain('missing-table-reference')
    expect(typoWarnings[0]?.fix).toContain('models.keep')

    expect(await engine.lintAdHocSql(owner, 'select from where')).toEqual([])
    expect(await db.rows<{ id: number }>('select id from raw.keep order by id')).toEqual([
      { id: 1 },
      { id: 2 },
    ])

    const pad = 'a'.repeat(160)
    const straddleSql = `select id from models.keep where label like '%${pad}${secret}%' or label = '${secret}'`
    const profile = await engine.profileSql(owner, straddleSql)
    expect(profile).not.toBeNull()
    expect(JSON.stringify(profile)).not.toContain(secret)
    expect(JSON.stringify(profile)).not.toContain('etlo_diag_secret')
    expect(JSON.stringify(profile)).toContain('***')

    const mismatch = await engine.verifyQueryRewrite(
      owner,
      `select '${secret}'`,
      "select 'postgresql://u:pg_secret_999@db.internal/app'",
    )
    expect(mismatch).toMatchObject({ equivalent: false, reason: 'schema-mismatch' })
    expect(JSON.stringify(mismatch)).not.toContain(secret)
    expect(JSON.stringify(mismatch)).not.toContain('pg_secret_999')
    expect(JSON.stringify(mismatch)).toContain('***')

    const structMismatch = await engine.verifyQueryRewrite(
      owner,
      `select {'${secret}': 1} as a`,
      'select 1 as a',
    )
    expect(structMismatch).toMatchObject({ equivalent: false, reason: 'schema-mismatch' })
    expect(JSON.stringify(structMismatch)).not.toContain(secret)
    expect(JSON.stringify(structMismatch)).toContain('***')

    let refusedError: unknown
    try {
      await engine.profileSql(owner, `select * from fake_schema.${secret}`)
    } catch (error) {
      refusedError = error
    }
    expect(refusedError).toBeInstanceOf(QueryRefused)
    expect((refusedError as Error).message).not.toContain(secret)
    expect((refusedError as Error).message).toContain('***')

    const sourcesDir = join(engine.root, 'sources')
    await chmod(sourcesDir, 0o000)
    try {
      expect(await engine.profileSql(owner, straddleSql)).toBeNull()
      await expect(engine.verifyQueryRewrite(owner, `select '${secret}'`, 'select 1 as x')).rejects.toThrow(
        'Query verification failed.',
      )
    } finally {
      await chmod(sourcesDir, 0o755)
    }
  })
})
