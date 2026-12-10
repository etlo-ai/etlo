import type { RouteInput, RouteOutput } from '@etlo/engine'

export type {
  AgentUIMessage,
  BlockDef,
  BlockHeight,
  BlockLayout,
  BlockWidth,
  BrowseInput,
  BrowseResult,
  CellRule,
  CellTone,
  ColumnFilter,
  ColumnKind,
  DashboardBlockedModel,
  DashboardDef,
  DashboardFilter,
  DashboardStreamFrame,
  DashboardStreamMetaFrame,
  DashboardStreamWidgetFrame,
  DatePreset,
  DerivedMetricDef,
  EngineEvent,
  ExploreAlignedPoint,
  ExploreCalculation,
  ExploreCalculationAvailability,
  ExploreComparison,
  ExploreComparisonAvailability,
  ExploreComparisonData,
  ExploreRawPoint,
  ExploreRowsLeg,
  FilterCapabilities,
  FilterOp,
  FilterOperator,
  FilterValue,
  FilterValues,
  Grain,
  IgnoresFilters,
  LegendPosition,
  MetricCatalog,
  MetricDef,
  MetricExploreInput,
  MetricExploreRowsInput,
  MetricTimeInfo,
  MissingHandling,
  ModelCheck,
  ModelCheckChangeItem,
  ModelCheckChanges,
  ModelCheckHealth,
  ModelCheckOutcome,
  ModelChecksDetail,
  ModelDimension,
  ModelMetadata,
  ModelStatus,
  NumberFilterOp,
  NumberFilterValue,
  NumberStyle,
  ReferenceLine,
  SelectExcludeValue,
  SelectItemValue,
  SiteToolName,
  SortSpec,
  TableStyle,
  TableTotal,
  TextBlockDef,
  TextFilterOp,
  TextFilterValue,
  ThemeOffer,
  ThemesInUse,
  UnaryFilterOp,
  UnreadableMetric,
  ValueFormat,
  WidgetDef,
  WidgetMetricDetails,
  WidgetMetricInfo,
  WidgetPalette,
  WidgetType,
} from '@etlo/engine'

export type Overview = RouteOutput<'GET /api/overview'>
export type DashboardFolder = Overview['dashboardFolders'][number]
export type SourceOverview = Overview['sources'][number]
export type Reader = RouteOutput<'GET /api/sources/:id/readers'>[number]
export type LeftBehind = RouteOutput<'DELETE /api/sources/:id'>['left'][number]
export type SettingsSaved = RouteOutput<'PUT /api/sources/:id/settings'>
export type SourceReach = RouteOutput<'POST /api/sources/hosts'>
export type FieldOptionsOutcome = RouteOutput<'POST /api/sources/options'>
type AccountOutcome = RouteOutput<'POST /api/sources/account'>
export type SourceAccount = Extract<AccountOutcome, { status: 'loaded' }>['account']
export type DraftInput = RouteInput<'POST /api/sources/account'>
export type ConnectionTest = RouteOutput<'POST /api/sources/test'>
export type FieldOptionsInput = RouteInput<'POST /api/sources/options'>
export type SourceTablesOutcome = RouteOutput<'POST /api/sources/tables'>
export type DatabaseTable = Extract<SourceTablesOutcome, { status: 'loaded' }>['tables'][number]
export type SourceStreamsOutcome = RouteOutput<'POST /api/sources/streams'>
export type DiscoveredStream = Extract<SourceStreamsOutcome, { status: 'loaded' }>['streams'][number]
export type StreamChanges = NonNullable<RouteInput<'PUT /api/sources/:id/settings'>['streams']>
export type SourceSettings = RouteOutput<'GET /api/sources/:id/settings'>
export type ResyncOf = RouteInput<'POST /api/sources/:id/resync'>['of']
export type SavedSettings = Pick<SourceSettings, 'config' | 'credentials'>
export type DashboardData = RouteOutput<'GET /api/dashboards/:id'>
export type UnresolvedLiveValue = RouteOutput<'PUT /api/dashboards/:id/blocks/:id'>['unresolved'][number]
export type WidgetData = DashboardData['widgets'][number]
export type ExploreCut = RouteInput<'POST /api/dashboards/:id/explore'>
export type ExploreData = RouteOutput<'POST /api/dashboards/:id/explore'>
export type ExploreNarrowing = ExploreData['narrowings'][number]
export type ExploreRowsInput = RouteInput<'POST /api/dashboards/:id/explore/rows'>
export type ExplorePoint = NonNullable<ExploreRowsInput['point']>
export type LineageResult = RouteOutput<'GET /api/tables/:id/lineage'>
export type ProjectLineageResult = RouteOutput<'GET /api/lineage'>
export type ColumnLineageEntry = LineageResult['columns'][number]
export type PartialLineageNode = LineageResult['partialNodes'][number]
export type FilterClause = LineageResult['upstream']['filters'][number]['clauses'][number]
export type DownstreamWidget = LineageResult['downstream']['widgets'][number]
export type LineageEdgeKind = LineageResult['downstream']['models'][number]['via']
export type FilterOptions = RouteOutput<'GET /api/dashboards/:id/filter-options'>
export type AgentSettings = RouteOutput<'GET /api/settings'>
export type AgentModelList = RouteOutput<'GET /api/settings/models'>
export type AgentSetup = RouteOutput<'GET /api/sign-ins'>
export type SignInStatus = AgentSetup['signIns'][number]
export type SignInId = SignInStatus['id']
export type ConnectorSummary = RouteOutput<'GET /api/connectors'>[number]
export type ConnectorDetail = RouteOutput<'GET /api/connectors/:id'>
export type StreamTableDetail = ConnectorDetail['streamDetails'][string]
export type StreamColumnDetail = StreamTableDetail['columns'][number]
export type StreamChildTableDetail = StreamTableDetail['childTables'][number]
export type FormConnector = Pick<
  ConnectorSummary,
  | 'id'
  | 'name'
  | 'description'
  | 'category'
  | 'configFields'
  | 'setup'
  | 'hasIcon'
  | 'hasAccount'
  | 'hasTest'
  | 'hasStreamTemplates'
  | 'sourceRead'
  | 'connectionString'
  | 'streams'
>
export type NewSourceInput = RouteInput<'POST /api/community/:id/add'>
type CommunityListing = RouteOutput<'GET /api/community'>
export type CommunityEntry = CommunityListing['connectors'][number]
export type CommunityConnectorDetail = RouteOutput<'GET /api/community/:id'>
export type SqlSchema = RouteOutput<'GET /api/schema'>
export type ProjectTimezone = RouteOutput<'GET /api/project/timezone'>
export type ProjectContext = RouteOutput<'GET /api/project/context'>
export type PublishOutcome = RouteOutput<'POST /api/connectors/:id/publish'>
type ConnectorTestOutcome = RouteOutput<'POST /api/connectors/:id/test'>
export type ConnectorTestResult = Extract<ConnectorTestOutcome, { status: 'tested' }>['result']
export type ThreadSummary = RouteOutput<'GET /api/threads'>[number]
export type HistoryEntry = RouteOutput<'GET /api/history'>[number]
export type FileDiff = RouteOutput<'GET /api/history/:id'>[number]
export type TurnValueChanges = RouteOutput<'GET /api/turns/:id/value-changes'>
export type KeptValueChanges = Extract<TurnValueChanges, { kind: 'kept' }>['changes']
export type Me = RouteOutput<'GET /api/me'>
export type Role = Me['role']
type MemberList = RouteOutput<'GET /api/members'>
export type Member = MemberList['members'][number]
export type Invitation = MemberList['invitations'][number]
export type AccessTokenSummary = RouteOutput<'GET /api/access-tokens'>['accessTokens'][number]
export type CreatedAccessToken = RouteOutput<'POST /api/access-tokens'>
