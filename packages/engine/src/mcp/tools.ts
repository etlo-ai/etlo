import type { Tool as McpTool } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { AccessTokenSummary } from '../db/meta/index.ts'
import type { Engine } from '../engine.ts'
import { getDashboardTool, queryWidgetTool } from './dashboard-tools.ts'
import { getLineageTool } from './lineage-tool.ts'
import { listMetricsTool, queryMetricTool } from './metric-tools.ts'
import { getModelTool } from './model-tool.ts'
import { runQueryTool } from './query-tool.ts'
import { syncStatusTool } from './sync-status-tool.ts'
import { getWorkspaceContextTool, listTablesTool } from './workspace-tools.ts'

export interface McpCaller {
  principal: Principal
  accessToken: AccessTokenSummary
}

interface McpToolContext {
  engine: Engine
  caller: McpCaller
  signal: AbortSignal
  now: Date
  querySlot: <T>(work: () => Promise<T>) => Promise<T>
}

export interface McpServerTool<Input extends z.ZodObject = z.ZodObject> {
  name: string
  description: string
  inputSchema: Input
  // TypeScript: a method's parameters compare bivariantly, so a tool with its own input schema joins the list.
  execute(input: z.output<Input>, context: McpToolContext): Promise<unknown>
}

export const MCP_SERVER_TOOLS: readonly McpServerTool[] = [
  getWorkspaceContextTool,
  listTablesTool,
  getModelTool,
  listMetricsTool,
  queryMetricTool,
  getDashboardTool,
  queryWidgetTool,
  getLineageTool,
  runQueryTool,
  syncStatusTool,
]

function listing(tool: McpServerTool): McpTool {
  // MCP: a tool's inputSchema is a JSON Schema of `type: 'object'`, as a zod object's is.
  const inputSchema = z.toJSONSchema(tool.inputSchema) as McpTool['inputSchema']
  return { name: tool.name, description: tool.description, inputSchema }
}

export function mcpServerToolListing() {
  return MCP_SERVER_TOOLS.map(listing)
}
