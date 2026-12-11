import { parseTimezone, UTC } from '@etlo/calendar'
import { BUILT_IN_THEMES, STOCK_THEME } from '@etlo/theme'
import { asSchema } from 'ai'
import { afterEach, describe, expect, test } from 'bun:test'
import { MAX_MCP_INSTRUCTIONS_CHARS, mcpServerInstructions } from '../mcp/instructions.ts'
import { MCP_SERVER_TOOLS } from '../mcp/tools.ts'
import { admin, cleanup, member, openTestEngine, owner } from '../testing/harness.ts'
import { agentInstructions, agentToolNames, toolsFor, type AgentContext, type ToolScope } from './agent.ts'
import { CONNECTORS, CONNECTOR_AUTHORING_GUIDE, CONNECTORS_MEMBER } from './connector-instructions.ts'
import { connectorReferencePart } from './connector-reference.ts'
import { EDITING, type DraftScope } from './editor-tools.ts'
import { CAPABILITIES, gateFromContext, gateFromScope, loadoutFor } from './loadouts.ts'
import { DELETING, DELETING_MEMBER, HOW_TO_WORK, METRICS, METRIC_WIDGETS } from './project-instructions.ts'
import {
  DUCKDB_DIALECT_RULE,
  LOCAL_TIME_AND_DATE_RULE,
  PROJECT_CONTEXT_SECURITY_BOUNDARY,
  projectTimezoneRule,
  SARGABLE_TIME_PREDICATES_RULE,
  SYNCED_TABLE_BOOKKEEPING_RULE,
} from '../shared/warehouse-rules.ts'
import { SCRAPING, SCRAPING_GUIDE } from './site-tools.ts'
import { SYNCING, SYNCING_GUIDE, SYNCING_MEMBER } from './sync-tools.ts'
import { THEMES_GUIDE, type ThemesInUse } from './theme-tools.ts'

afterEach(cleanup)

const CLAY = BUILT_IN_THEMES.find((theme) => theme.id === 'clay')!
const THEMES: ThemesInUse = { appearance: 'dark', light: STOCK_THEME, dark: CLAY }
const DRAFT: DraftScope = { dashboardId: 'sales', turnId: 'turn-1' }

const BUDGET_CHARS = {
  ownerChat: 16_800,
  memberChat: 15_800,
  editor: 12_500,
  mcp: MAX_MCP_INSTRUCTIONS_CHARS,
} as const

const SCHEMA_BUDGET_CHARS = {
  ownerChat: 46_000,
  memberChat: 30_500,
  editor: 28_000,
  mcp: 16_500,
} as const

async function toolSchemaChars(
  tools: Record<string, { description?: string; inputSchema?: unknown }>,
): Promise<number> {
  let total = 0
  for (const [name, definition] of Object.entries(tools)) {
    const inputSchema = definition.inputSchema
      ? await asSchema(definition.inputSchema as never).jsonSchema
      : {}
    total += JSON.stringify({ name, description: definition.description ?? '', inputSchema }).length
  }
  return total
}

describe('shared warehouse and security rules', () => {
  test('owner, member, editor, and MCP all render the canonical shared rules', () => {
    const timezone = parseTimezone('Europe/Berlin')!
    const prompts = [
      agentInstructions({ principal: owner, timezone }),
      agentInstructions({ principal: member, timezone }),
      agentInstructions({
        principal: owner,
        timezone,
        dashboardId: 'sales',
        editor: {},
        projectContext: { kind: 'present', markdown: 'Fiscal year starts Feb 1.', bytes: 25 },
      }),
      mcpServerInstructions(timezone),
    ]

    for (const prompt of prompts) {
      expect(prompt).toContain(SYNCED_TABLE_BOOKKEEPING_RULE)
      expect(prompt).toContain(DUCKDB_DIALECT_RULE)
      expect(prompt).toContain(projectTimezoneRule(timezone))
      expect(prompt).toContain(LOCAL_TIME_AND_DATE_RULE)
      expect(prompt).toContain(SARGABLE_TIME_PREDICATES_RULE)
      expect(prompt).toContain(PROJECT_CONTEXT_SECURITY_BOUNDARY)
    }
  })
})

describe('capability loadout tool-to-instruction parity', () => {
  test('every capability declares unique ids and exact toolNames matching its tool factory', async () => {
    const engine = await openTestEngine()
    const ids = CAPABILITIES.map((capability) => capability.id)
    expect(new Set(ids).size).toBe(ids.length)

    const scope: ToolScope = { draft: DRAFT, thread: 'thread-1', keepsThemes: true }
    const covered = new Set<string>()
    for (const capability of CAPABILITIES) {
      const produced = Object.keys(capability.tools(engine, owner, scope)).sort()
      expect(produced).toEqual([...capability.toolNames].sort())
      for (const name of produced) covered.add(name)
    }

    expect([...covered].sort()).toEqual(agentToolNames().sort())
  })

  const modes: readonly { label: string; context: AgentContext; scope: ToolScope }[] = [
    {
      label: 'owner chat',
      context: { principal: owner, timezone: UTC },
      scope: { keepsThemes: false },
    },
    {
      label: 'admin chat',
      context: { principal: admin, timezone: UTC },
      scope: { keepsThemes: false },
    },
    {
      label: 'member chat',
      context: { principal: member, timezone: UTC },
      scope: { keepsThemes: false },
    },
    {
      label: 'owner chat with themes',
      context: { principal: owner, timezone: UTC, themes: THEMES },
      scope: { keepsThemes: true },
    },
    {
      label: 'editor (owner)',
      context: { principal: owner, timezone: UTC, dashboardId: 'sales', editor: {} },
      scope: { draft: DRAFT, keepsThemes: false },
    },
    {
      label: 'editor (member) with themes',
      context: { principal: member, timezone: UTC, dashboardId: 'sales', editor: {}, themes: THEMES },
      scope: { draft: DRAFT, keepsThemes: true },
    },
  ]

  for (const { label, context, scope } of modes) {
    test(`${label}: exposed tools and prompt slices stay in exact parity with no hidden-tool leakage`, async () => {
      const engine = await openTestEngine()
      const allTools = agentToolNames()
      const scopeGate = gateFromScope(context.principal.role, scope)
      const contextGate = gateFromContext(context)
      expect(scopeGate).toEqual(contextGate)

      const active = loadoutFor(scopeGate)
      const seen = new Set<string>()
      for (const capability of active) {
        for (const name of capability.toolNames) {
          expect(seen.has(name)).toBe(false)
          seen.add(name)
        }
      }

      const exposed = Object.keys(toolsFor(engine, context.principal, scope))
      expect(exposed.sort()).toEqual([...seen].sort())

      const instructions = agentInstructions(context)
      for (const capability of active) {
        const section = capability.prompt(context)
        expect(section).toBeDefined()
        expect(section!.length).toBeGreaterThan(0)
        expect(instructions).toContain(section!)
      }

      const exposedSet = new Set(exposed)
      for (const hiddenTool of allTools) {
        if (exposedSet.has(hiddenTool)) continue
        expect(instructions).not.toMatch(new RegExp(`\\b${hiddenTool}\\b`))
      }
    })
  }

  test('member chat never receives admin connector, scraping, sync, or delete write guidance', () => {
    const memberPrompt = agentInstructions({ principal: member, timezone: UTC })
    expect(memberPrompt).toContain(CONNECTORS_MEMBER)
    expect(memberPrompt).toContain(SYNCING_MEMBER)
    expect(memberPrompt).toContain(DELETING_MEMBER)
    expect(memberPrompt).not.toContain(CONNECTORS)
    expect(memberPrompt).not.toContain(SCRAPING)
    expect(memberPrompt).not.toContain(SYNCING)
    expect(memberPrompt).not.toContain(DELETING)
    expect(memberPrompt).not.toContain(EDITING)
    expect(memberPrompt).not.toContain('Themes:')
  })

  test('editor mode receives metric-widget and draft guidance, never chat save/model/connector/sync guidance', () => {
    const editorPrompt = agentInstructions({
      principal: owner,
      timezone: UTC,
      dashboardId: 'sales',
      editor: {},
    })
    expect(editorPrompt).toContain(EDITING)
    expect(editorPrompt).toContain(METRIC_WIDGETS)
    expect(editorPrompt).not.toContain(HOW_TO_WORK)
    expect(editorPrompt).not.toContain(METRICS)
    expect(editorPrompt).not.toContain(CONNECTORS)
    expect(editorPrompt).not.toContain(CONNECTORS_MEMBER)
    expect(editorPrompt).not.toContain(SCRAPING)
    expect(editorPrompt).not.toContain(SYNCING)
    expect(editorPrompt).not.toContain(SYNCING_MEMBER)
    expect(editorPrompt).not.toContain(DELETING)
    expect(editorPrompt).not.toContain(DELETING_MEMBER)
    expect(editorPrompt).not.toContain('save_dashboard')
    expect(editorPrompt).not.toContain('save_model')
  })

  test('MCP server instructions document every exposed read-only tool and leak no write-only agent tool', () => {
    const mcpToolNames = new Set(MCP_SERVER_TOOLS.map((tool) => tool.name))
    const instructions = mcpServerInstructions(UTC)

    for (const toolName of mcpToolNames) {
      expect(instructions).toContain(toolName)
    }

    for (const agentTool of agentToolNames()) {
      if (mcpToolNames.has(agentTool)) continue
      expect(instructions).not.toMatch(new RegExp(`\\b${agentTool}\\b`))
    }
  })
})

describe('prompt character budgets', () => {
  test('every mode stays within its character ceiling', () => {
    const ownerPrompt = agentInstructions({ principal: owner, timezone: UTC })
    const memberPrompt = agentInstructions({ principal: member, timezone: UTC })
    const editorPrompt = agentInstructions({
      principal: owner,
      timezone: UTC,
      dashboardId: 'sales',
      editor: {},
    })
    const longestTimezone = parseTimezone('America/Argentina/ComodRivadavia')!
    const mcpUtc = mcpServerInstructions(UTC)
    const mcpLongest = mcpServerInstructions(longestTimezone)

    expect(ownerPrompt.length).toBeLessThanOrEqual(BUDGET_CHARS.ownerChat)
    expect(memberPrompt.length).toBeLessThanOrEqual(BUDGET_CHARS.memberChat)
    expect(editorPrompt.length).toBeLessThanOrEqual(BUDGET_CHARS.editor)
    expect(mcpUtc.length).toBeLessThanOrEqual(BUDGET_CHARS.mcp)
    expect(mcpLongest.length).toBeLessThanOrEqual(BUDGET_CHARS.mcp)
  })

  test('heavy situational guides stay out of always-on prompts and load via connector_reference or read_guide', () => {
    const ownerPrompt = agentInstructions({ principal: owner, timezone: UTC, themes: THEMES })
    expect(ownerPrompt).not.toContain(CONNECTOR_AUTHORING_GUIDE)
    expect(ownerPrompt).not.toContain(SCRAPING_GUIDE)
    expect(ownerPrompt).not.toContain(SYNCING_GUIDE)
    expect(ownerPrompt).not.toContain(THEMES_GUIDE)

    const index = connectorReferencePart(undefined) as {
      core: string
      guide: string
      topics: { topic: string }[]
    }
    expect(index.guide).toBe(CONNECTOR_AUTHORING_GUIDE)
    expect(index.topics.some((entry) => entry.topic === 'scraping')).toBe(true)
    expect(connectorReferencePart('scraping')).toMatchObject({ topic: 'scraping', text: SCRAPING_GUIDE })
  })

  test('tool JSON schema sizes stay within explicit ceilings across all modes', async () => {
    const engine = await openTestEngine()
    const ownerSchema = await toolSchemaChars(toolsFor(engine, owner, { keepsThemes: false }) as never)
    const memberSchema = await toolSchemaChars(toolsFor(engine, member, { keepsThemes: false }) as never)
    const editorSchema = await toolSchemaChars(
      toolsFor(engine, owner, { draft: DRAFT, keepsThemes: false }) as never,
    )
    const mcpSchema = JSON.stringify(MCP_SERVER_TOOLS).length

    expect(ownerSchema).toBeLessThanOrEqual(SCHEMA_BUDGET_CHARS.ownerChat)
    expect(memberSchema).toBeLessThanOrEqual(SCHEMA_BUDGET_CHARS.memberChat)
    expect(editorSchema).toBeLessThanOrEqual(SCHEMA_BUDGET_CHARS.editor)
    expect(mcpSchema).toBeLessThanOrEqual(SCHEMA_BUDGET_CHARS.mcp)
  })
})
