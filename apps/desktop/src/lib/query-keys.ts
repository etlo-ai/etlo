import type { Page } from '~/components/data-grid/pagination'
import type {
  AgentSettings,
  ColumnFilter,
  DraftInput,
  ExploreCut,
  ExploreRowsInput,
  FieldOptionsInput,
  FilterValues,
  Grain,
  MetricExploreInput,
  MetricExploreRowsInput,
  SortSpec,
} from '~/lib/engine'

const NOT_A_VIEW = new Set<unknown>(['filter-options', 'sql', 'explore', 'explore-rows'])

export const queryKeys = {
  overview: ['overview'] as const,
  history: {
    all: ['history'] as const,
    list: ['history', 'list'] as const,
  },
  changeDiff: (id: string) => ['change-diff', id] as const,
  valueChanges: {
    all: ['value-changes'] as const,
    turn: (turnId: string) => ['value-changes', turnId] as const,
  },
  settings: ['settings'] as const,
  limits: ['limits'] as const,
  engineLimitsConfig: ['engine-limits-config'] as const,
  engineStorage: ['engine-storage'] as const,
  agentSetup: ['agent-setup'] as const,
  schema: ['schema'] as const,
  engine: ['engine'] as const,
  connectors: ['connectors'] as const,
  desktopUser: ['desktop-user'] as const,
  version: ['version'] as const,
  installedFonts: ['installed-fonts'] as const,
  me: ['me'] as const,
  account: ['account'] as const,
  members: ['members'] as const,
  accessTokens: ['access-tokens'] as const,
  localMcpServer: ['local-mcp-server'] as const,
  connections: ['connections'] as const,
  tailscale: ['tailscale'] as const,
  discovery: ['discovery'] as const,
  sharing: ['sharing'] as const,
  project: ['project'] as const,
  projectTimezone: ['project-timezone'] as const,
  projectContext: ['project-context'] as const,
  fieldOptions: (input: FieldOptionsInput) => ['field-options', input] as const,
  draftAccount: (input: DraftInput) => ['draft-account', input] as const,
  sourceTables: (input: DraftInput) => ['source-tables', input] as const,
  sourceStreams: {
    all: ['source-streams'] as const,
    of: (input: DraftInput) => ['source-streams', input] as const,
  },
  sourceReadiness: {
    all: ['source-readiness'] as const,
    of: (input: DraftInput) => ['source-readiness', input] as const,
    keyTest: (input: DraftInput) => ['source-readiness', 'key-test', input] as const,
  },
  sourceHosts: (input: { connector: string; config: Record<string, unknown> }) =>
    ['source-hosts', input] as const,
  sourceSettings: (id: string) => ['source-settings', id] as const,
  sourceReaders: (id: string) => ['source-readers', id] as const,
  connector: {
    all: ['connector'] as const,
    one: (id: string) => ['connector', id] as const,
    icon: (id: string) => ['connector', id, 'icon'] as const,
  },
  community: {
    all: ['community'] as const,
    list: ['community', 'list'] as const,
    one: (id: string | null) => ['community', id] as const,
    icon: (id: string) => ['community', id, 'icon'] as const,
  },
  thread: {
    all: ['thread'] as const,
    list: ['thread', 'list'] as const,
    one: (id: string) => ['thread', id] as const,
  },
  dashboard: {
    all: ['dashboard'] as const,
    one: (id: string) => ['dashboard', id] as const,
    data: <F>(id: string, filters: F) => ['dashboard', id, filters] as const,
    draft: {
      all: (id: string) => ['dashboard', id, 'draft'] as const,
      data: <F>(id: string, filters: F) => ['dashboard', id, 'draft', filters] as const,
    },
    filterOptionsPrefix: (id: string) => ['dashboard', id, 'filter-options'] as const,
    filterOptions: (id: string, filters?: FilterValues) =>
      filters && Object.keys(filters).length > 0
        ? (['dashboard', id, 'filter-options', filters] as const)
        : (['dashboard', id, 'filter-options'] as const),
    widgetSql: (id: string, widgetId: string, filters: FilterValues) =>
      ['dashboard', id, 'sql', widgetId, filters] as const,
    explore: (id: string, cut: ExploreCut) => ['dashboard', id, 'explore', cut] as const,
    exploreRows: (id: string, input: ExploreRowsInput) => ['dashboard', id, 'explore-rows', input] as const,
    idOf: (queryKey: readonly unknown[]) =>
      queryKey[0] === 'dashboard' && typeof queryKey[1] === 'string' ? queryKey[1] : undefined,
    isViewKey: (queryKey: readonly unknown[]) => queryKey[0] === 'dashboard' && !NOT_A_VIEW.has(queryKey[2]),
  },
  tableRows: {
    all: ['table-rows'] as const,
    table: (table: string) => ['table-rows', table] as const,
    page: (table: string, sort: SortSpec[], filters: ColumnFilter[], page: Page) =>
      ['table-rows', table, sort, filters, page] as const,
  },
  lineage: {
    all: ['lineage'] as const,
    project: ['lineage', 'project'] as const,
    of: (table: string, column?: string) => ['lineage', table, column ?? null] as const,
  },
  modelChecks: {
    all: ['model-checks'] as const,
    list: ['model-checks', 'list'] as const,
    one: (name: string) => ['model-checks', 'one', name] as const,
  },
  metrics: {
    all: ['metrics'] as const,
    list: ['metrics', 'list'] as const,
    readers: (id: string) => ['metrics', 'readers', id] as const,
    explore: (id: string, cut: MetricExploreInput) => ['metrics', id, 'explore', cut] as const,
    exploreRows: (id: string, input: MetricExploreRowsInput) =>
      ['metrics', id, 'explore-rows', input] as const,
    pulse: (id: string, part: 'total' | 'series' | 'target', period: string, grain: Grain | null = null) =>
      ['metrics', id, 'pulse', part, period, grain] as const,
  },
  sql: (sql: string, sort: SortSpec[], page: Page) => ['sql', sql, sort, page] as const,
  queryLint: (sql: string) => ['query', 'lint', sql] as const,
  agentModels: {
    all: ['agent-models'] as const,
    one: (providerId: string, hasApiKey: boolean, runsOn: AgentSettings['runsOn']) =>
      ['agent-models', providerId, hasApiKey, runsOn] as const,
  },
}
