import type { Timezone } from '@etlo/calendar'
import { can, type Principal, type Role } from '../auth/principal.ts'
import type { Engine } from '../engine.ts'
import type { ProjectContext } from '../workspace/project-context.ts'
import { CONNECTORS, CONNECTORS_MEMBER } from './connector-instructions.ts'
import { connectorTools } from './connector-tools.ts'
import { coreInstructions } from './core-instructions.ts'
import { DRAFT_TOOLS, draftTools, EDITING, type DraftScope, type EditorContext } from './editor-tools.ts'
import { folderTools } from './folder-tools.ts'
import { GUIDE_TOOLS, guidesPrompt, guideTools, guideToolsForTopics, type GuideTopic } from './guide-tools.ts'
import { CONTEXT_NOTES } from './message-context.ts'
import { metricTools } from './metric-tools.ts'
import {
  DELETING,
  DELETING_MEMBER,
  FAST_MODELS,
  HOW_TO_WORK,
  METRICS,
  MODEL_CHECKS,
  PROJECT_CONTEXT,
  projectContextSection,
  SAVE_COST,
  VALUE_CHANGES,
} from './project-instructions.ts'
import { projectTools } from './project-tools.ts'
import { SCRAPING, SITE_TOOLS, siteTools } from './site-tools.ts'
import { sourceTools } from './source-tools.ts'
import { SYNCING, SYNCING_MEMBER, syncTools } from './sync-tools.ts'
import { THEME_TOOLS, themesInstructions, themeTools, type ThemesInUse } from './theme-tools.ts'

export type AgentToolSet = ReturnType<typeof draftTools> &
  ReturnType<typeof guideTools> &
  ReturnType<typeof siteTools> &
  ReturnType<typeof themeTools> &
  ReturnType<typeof projectTools> &
  ReturnType<typeof folderTools> &
  ReturnType<typeof metricTools> &
  ReturnType<typeof connectorTools> &
  ReturnType<typeof sourceTools> &
  ReturnType<typeof syncTools>

type AgentToolName = keyof AgentToolSet

type CapabilityId =
  | 'core'
  | 'dashboard_editor'
  | 'connectors_admin'
  | 'connectors_member'
  | 'scraping'
  | 'syncing_admin'
  | 'syncing_member'
  | 'project_authoring'
  | 'metrics_authoring'
  | 'deleting_admin'
  | 'deleting_member'
  | 'themes'
  | 'guides'

export type LoadoutMode = 'chat' | 'editor'

export interface LoadoutGate {
  role: Role
  mode: LoadoutMode
  keepsThemes: boolean
}

export interface ToolScope {
  draft?: DraftScope
  thread?: string
  keepsThemes: boolean
}

export interface AgentContext {
  principal: Principal
  timezone: Timezone
  dashboardId?: string
  editor?: EditorContext
  threadId?: string
  themes?: ThemesInUse
  projectContext?: ProjectContext
}

export interface Capability {
  readonly id: CapabilityId
  readonly toolNames: readonly AgentToolName[]
  readonly guideTopic?: GuideTopic
  enabled(gate: LoadoutGate): boolean
  tools(engine: Engine, principal: Principal, scope: ToolScope): Partial<AgentToolSet>
  prompt(context: AgentContext): string | undefined
}

const CORE_PROJECT_TOOLS = ['list_tables', 'run_query', 'get_model', 'get_lineage'] as const
const CORE_METRIC_TOOLS = ['list_metrics', 'query_metric'] as const
const PROJECT_AUTHORING_TOOLS = [
  'get_project',
  'get_dashboard',
  'save_model',
  'save_models',
  'save_dashboard',
  'save_project_context',
  'verify_query_rewrite',
] as const
const FOLDER_AUTHORING_TOOLS = ['save_dashboard_folder', 'move_dashboard_to_folder'] as const
const METRIC_AUTHORING_TOOLS = ['save_metric'] as const
const MEMBER_CONNECTOR_TOOLS = ['read_url', 'get_connector', 'get_stream'] as const
const ADMIN_CONNECTOR_TOOLS = [
  'read_url',
  'search_community',
  'get_connector',
  'get_stream',
  'connector_reference',
  'save_connector',
  'save_stream',
  'test_connector',
] as const
const ADMIN_SOURCE_TOOLS = [
  'add_source',
  'list_source_tables',
  'set_table_cursor',
  'set_source_streams',
] as const
const ADMIN_SYNC_TOOLS = ['sync_source', 'sync_status', 'sync_history', 'sync_trace', 'stop_sync'] as const
const MEMBER_SYNC_TOOLS = ['sync_status', 'sync_history'] as const
const MEMBER_DELETE_PROJECT_TOOLS = ['delete_model', 'delete_dashboard'] as const
const MEMBER_DELETE_FOLDER_TOOLS = ['delete_dashboard_folder'] as const
const MEMBER_DELETE_METRIC_TOOLS = ['delete_metric'] as const
const ADMIN_DELETE_SOURCE_TOOLS = ['delete_source'] as const
const ADMIN_DELETE_CONNECTOR_TOOLS = ['delete_connector', 'remove_stream'] as const

const PROJECT_AUTHORING_PROMPT = [
  HOW_TO_WORK,
  PROJECT_CONTEXT,
  FAST_MODELS,
  MODEL_CHECKS,
  VALUE_CHANGES,
  SAVE_COST,
].join('\n\n')

function pickTools<T extends Record<string, unknown>, K extends keyof T>(
  all: T,
  keys: readonly K[],
): Pick<T, K> {
  const selected = {} as Pick<T, K>
  for (const key of keys) selected[key] = all[key]
  return selected
}

function modeOfContext(context: AgentContext): LoadoutMode {
  return context.editor && context.dashboardId ? 'editor' : 'chat'
}

export function gateFromScope(role: Role, scope: ToolScope): LoadoutGate {
  return {
    role,
    mode: scope.draft ? 'editor' : 'chat',
    keepsThemes: scope.keepsThemes,
  }
}

export function gateFromContext(context: AgentContext): LoadoutGate {
  return {
    role: context.principal.role,
    mode: modeOfContext(context),
    keepsThemes: context.themes !== undefined,
  }
}

export const CAPABILITIES: readonly Capability[] = [
  {
    id: 'core',
    toolNames: [...CORE_PROJECT_TOOLS, ...CORE_METRIC_TOOLS],
    enabled: () => true,
    tools: (engine, principal) => ({
      ...pickTools(projectTools(engine, principal), CORE_PROJECT_TOOLS),
      ...pickTools(metricTools(engine, principal), CORE_METRIC_TOOLS),
    }),
    prompt: (context) => coreInstructions(context.timezone, modeOfContext(context)),
  },
  {
    id: 'dashboard_editor',
    toolNames: DRAFT_TOOLS,
    enabled: (gate) => gate.mode === 'editor',
    tools: (engine, principal, scope) => draftTools(engine, principal, scope.draft),
    prompt: () => EDITING,
  },
  {
    id: 'connectors_admin',
    toolNames: [...ADMIN_CONNECTOR_TOOLS, ...ADMIN_SOURCE_TOOLS],
    enabled: (gate) => gate.mode === 'chat' && can(gate.role, 'manage'),
    tools: (engine, principal) => ({
      ...pickTools(connectorTools(engine, principal), ADMIN_CONNECTOR_TOOLS),
      ...pickTools(sourceTools(engine, principal), ADMIN_SOURCE_TOOLS),
    }),
    prompt: () => CONNECTORS,
  },
  {
    id: 'connectors_member',
    toolNames: MEMBER_CONNECTOR_TOOLS,
    enabled: (gate) => gate.mode === 'chat' && !can(gate.role, 'manage'),
    tools: (engine, principal) => pickTools(connectorTools(engine, principal), MEMBER_CONNECTOR_TOOLS),
    prompt: () => CONNECTORS_MEMBER,
  },
  {
    id: 'scraping',
    toolNames: SITE_TOOLS,
    enabled: (gate) => gate.mode === 'chat' && can(gate.role, 'manage'),
    tools: (engine, principal, scope) => siteTools(engine, principal, scope.thread),
    prompt: () => SCRAPING,
  },
  {
    id: 'syncing_admin',
    toolNames: ADMIN_SYNC_TOOLS,
    guideTopic: 'syncing',
    enabled: (gate) => gate.mode === 'chat' && can(gate.role, 'manage'),
    tools: (engine, principal) => syncTools(engine, principal),
    prompt: () => SYNCING,
  },
  {
    id: 'syncing_member',
    toolNames: MEMBER_SYNC_TOOLS,
    enabled: (gate) => gate.mode === 'chat' && !can(gate.role, 'manage'),
    tools: (engine, principal) => pickTools(syncTools(engine, principal), MEMBER_SYNC_TOOLS),
    prompt: () => SYNCING_MEMBER,
  },
  {
    id: 'project_authoring',
    toolNames: [...PROJECT_AUTHORING_TOOLS, ...FOLDER_AUTHORING_TOOLS],
    enabled: (gate) => gate.mode === 'chat',
    tools: (engine, principal) => ({
      ...pickTools(projectTools(engine, principal), PROJECT_AUTHORING_TOOLS),
      ...pickTools(folderTools(engine, principal), FOLDER_AUTHORING_TOOLS),
    }),
    prompt: () => PROJECT_AUTHORING_PROMPT,
  },
  {
    id: 'metrics_authoring',
    toolNames: METRIC_AUTHORING_TOOLS,
    enabled: (gate) => gate.mode === 'chat',
    tools: (engine, principal) => pickTools(metricTools(engine, principal), METRIC_AUTHORING_TOOLS),
    prompt: () => METRICS,
  },
  {
    id: 'deleting_admin',
    toolNames: [
      ...MEMBER_DELETE_PROJECT_TOOLS,
      ...MEMBER_DELETE_FOLDER_TOOLS,
      ...MEMBER_DELETE_METRIC_TOOLS,
      ...ADMIN_DELETE_SOURCE_TOOLS,
      ...ADMIN_DELETE_CONNECTOR_TOOLS,
    ],
    enabled: (gate) => gate.mode === 'chat' && can(gate.role, 'manage'),
    tools: (engine, principal) => ({
      ...pickTools(projectTools(engine, principal), MEMBER_DELETE_PROJECT_TOOLS),
      ...pickTools(folderTools(engine, principal), MEMBER_DELETE_FOLDER_TOOLS),
      ...pickTools(metricTools(engine, principal), MEMBER_DELETE_METRIC_TOOLS),
      ...pickTools(sourceTools(engine, principal), ADMIN_DELETE_SOURCE_TOOLS),
      ...pickTools(connectorTools(engine, principal), ADMIN_DELETE_CONNECTOR_TOOLS),
    }),
    prompt: () => DELETING,
  },
  {
    id: 'deleting_member',
    toolNames: [...MEMBER_DELETE_PROJECT_TOOLS, ...MEMBER_DELETE_FOLDER_TOOLS, ...MEMBER_DELETE_METRIC_TOOLS],
    enabled: (gate) => gate.mode === 'chat' && !can(gate.role, 'manage'),
    tools: (engine, principal) => ({
      ...pickTools(projectTools(engine, principal), MEMBER_DELETE_PROJECT_TOOLS),
      ...pickTools(folderTools(engine, principal), MEMBER_DELETE_FOLDER_TOOLS),
      ...pickTools(metricTools(engine, principal), MEMBER_DELETE_METRIC_TOOLS),
    }),
    prompt: () => DELETING_MEMBER,
  },
  {
    id: 'themes',
    toolNames: THEME_TOOLS,
    guideTopic: 'themes',
    enabled: (gate) => gate.keepsThemes,
    tools: () => themeTools(),
    prompt: (context) => (context.themes ? themesInstructions(context.themes) : undefined),
  },
  {
    id: 'guides',
    toolNames: GUIDE_TOOLS,
    enabled: (gate) => activeGuideTopicsFor(gate).length > 0,
    tools: (_engine, principal, scope) =>
      guideToolsForTopics(activeGuideTopicsFor(gateFromScope(principal.role, scope))),
    prompt: (context) => guidesPrompt(activeGuideTopicsFor(gateFromContext(context))),
  },
]

function activeGuideTopicsFor(gate: LoadoutGate): GuideTopic[] {
  const topics: GuideTopic[] = []
  for (const capability of CAPABILITIES) {
    if (capability.guideTopic !== undefined && capability.enabled(gate)) {
      topics.push(capability.guideTopic)
    }
  }
  return topics
}

export function loadoutFor(gate: LoadoutGate): Capability[] {
  return CAPABILITIES.filter((capability) => capability.enabled(gate))
}

export function loadoutTools(engine: Engine, principal: Principal, scope: ToolScope): AgentToolSet {
  const assembled: Record<string, unknown> = {}
  for (const capability of loadoutFor(gateFromScope(principal.role, scope))) {
    Object.assign(assembled, capability.tools(engine, principal, scope))
  }
  return assembled as AgentToolSet
}

export function loadoutInstructions(context: AgentContext): string {
  const sections = loadoutFor(gateFromContext(context)).flatMap((capability) => {
    const section = capability.prompt(context)
    return section ? [section] : []
  })
  return [...sections, ...projectContextSection(context.projectContext), CONTEXT_NOTES].join('\n\n')
}

export function allLoadoutToolNames(): string[] {
  return [...new Set(CAPABILITIES.flatMap((capability) => capability.toolNames))]
}
