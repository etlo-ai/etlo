import type { ComponentType } from 'react'
import { AgentIcon } from '~/components/agent-icon'
import {
  AccountIcon,
  AgentPanelIcon,
  AppearanceIcon,
  AreaChartIcon,
  BarChartIcon,
  BehaviourIcon,
  CalendarIcon,
  CalendarRangeIcon,
  CardsIcon,
  ChatContextIcon,
  CohortIcon,
  CommunityIcon,
  ConnectorsIcon,
  CopyIcon,
  DashboardIcon,
  DataIcon,
  DataSettingsIcon,
  DerivedIcon,
  DocumentIcon,
  DownloadIcon,
  EngineIcon,
  ErrorIcon,
  ExpandIcon,
  ExploreIcon,
  FilterIcon,
  FormattingIcon,
  FunnelIcon,
  HelpIcon,
  HistoryIcon,
  ImageIcon,
  InfoIcon,
  KeyIcon,
  KpiIcon,
  LineageIcon,
  LineChartIcon,
  LiveValueIcon,
  MembersIcon,
  MetricsIcon,
  ModelCheckAlertIcon,
  ModelCheckIcon,
  ModelIcon,
  NewChatIcon,
  PieChartIcon,
  PivotIcon,
  RowsIcon,
  ScatterIcon,
  SettingsIcon,
  SharingIcon,
  SidebarPanelIcon,
  SplitDiffIcon,
  SqlIcon,
  StarIcon,
  StyleIcon,
  SuccessIcon,
  TableIcon,
  UnifiedDiffIcon,
  WarningIcon,
  WaterfallIcon,
  WorkspaceIcon,
} from '~/components/icons'
import { McpIcon } from '~/components/mcp-icon'
import { PageBody } from '~/components/page-body'
import { Section } from '~/components/section'
import { Panel } from '~/components/ui/panel'

interface IconEntry {
  name: string
  icon: ComponentType<{ className?: string }>
  tone?: string
}

interface IconGroup {
  title: string
  description: string
  icons: readonly IconEntry[]
}

const GROUPS: readonly IconGroup[] = [
  {
    title: 'Workspace & navigation',
    description: 'Sidebar, tab bar, command palette, and settings sections.',
    icons: [
      { name: 'DashboardIcon', icon: DashboardIcon },
      { name: 'DataIcon', icon: DataIcon },
      { name: 'MetricsIcon', icon: MetricsIcon },
      { name: 'ConnectorsIcon', icon: ConnectorsIcon },
      { name: 'CommunityIcon', icon: CommunityIcon },
      { name: 'HistoryIcon', icon: HistoryIcon },
      { name: 'WorkspaceIcon', icon: WorkspaceIcon },
      { name: 'StarIcon', icon: StarIcon },
      { name: 'DocumentIcon', icon: DocumentIcon },
      { name: 'AccountIcon', icon: AccountIcon },
      { name: 'SharingIcon', icon: SharingIcon },
      { name: 'MembersIcon', icon: MembersIcon },
      { name: 'EngineIcon', icon: EngineIcon },
      { name: 'NewChatIcon', icon: NewChatIcon },
      { name: 'AgentIcon', icon: AgentIcon },
      { name: 'McpIcon', icon: McpIcon },
    ],
  },
  {
    title: 'Data & lineage',
    description: 'Tables, SQL models, checks, lineage graphs, and explore actions.',
    icons: [
      { name: 'TableIcon', icon: TableIcon },
      { name: 'ModelIcon', icon: ModelIcon },
      { name: 'SqlIcon', icon: SqlIcon },
      { name: 'LineageIcon', icon: LineageIcon },
      { name: 'DerivedIcon', icon: DerivedIcon },
      { name: 'LiveValueIcon', icon: LiveValueIcon },
      { name: 'ModelCheckIcon', icon: ModelCheckIcon },
      { name: 'ModelCheckAlertIcon', icon: ModelCheckAlertIcon },
      { name: 'ExploreIcon', icon: ExploreIcon },
      { name: 'RowsIcon', icon: RowsIcon },
    ],
  },
  {
    title: 'Widgets',
    description: 'Dashboard widget types in the editor picker, add menu, and drill controls.',
    icons: [
      { name: 'KpiIcon', icon: KpiIcon },
      { name: 'BarChartIcon', icon: BarChartIcon },
      { name: 'LineChartIcon', icon: LineChartIcon },
      { name: 'AreaChartIcon', icon: AreaChartIcon },
      { name: 'PieChartIcon', icon: PieChartIcon },
      { name: 'PivotIcon', icon: PivotIcon },
      { name: 'CohortIcon', icon: CohortIcon },
      { name: 'FunnelIcon', icon: FunnelIcon },
      { name: 'WaterfallIcon', icon: WaterfallIcon },
      { name: 'ScatterIcon', icon: ScatterIcon },
    ],
  },
  {
    title: 'Controls & layout',
    description: 'Filters, view switches, panel toggles, and appearance settings.',
    icons: [
      { name: 'FilterIcon', icon: FilterIcon },
      { name: 'CopyIcon', icon: CopyIcon },
      { name: 'ExpandIcon', icon: ExpandIcon },
      { name: 'ImageIcon', icon: ImageIcon },
      { name: 'DownloadIcon', icon: DownloadIcon },
      { name: 'CalendarIcon', icon: CalendarIcon },
      { name: 'CalendarRangeIcon', icon: CalendarRangeIcon },
      { name: 'CardsIcon', icon: CardsIcon },
      { name: 'DataSettingsIcon', icon: DataSettingsIcon },
      { name: 'StyleIcon', icon: StyleIcon },
      { name: 'AppearanceIcon', icon: AppearanceIcon },
      { name: 'FormattingIcon', icon: FormattingIcon },
      { name: 'BehaviourIcon', icon: BehaviourIcon },
      { name: 'SettingsIcon', icon: SettingsIcon },
      { name: 'KeyIcon', icon: KeyIcon },
      { name: 'SidebarPanelIcon', icon: SidebarPanelIcon },
      { name: 'AgentPanelIcon', icon: AgentPanelIcon },
      { name: 'SplitDiffIcon', icon: SplitDiffIcon },
      { name: 'UnifiedDiffIcon', icon: UnifiedDiffIcon },
      { name: 'ChatContextIcon', icon: ChatContextIcon },
    ],
  },
  {
    title: 'Status',
    description: 'Borderless soft-fill indicators for toasts, alerts, notices, and help triggers.',
    icons: [
      { name: 'InfoIcon', icon: InfoIcon, tone: 'text-info-foreground' },
      { name: 'SuccessIcon', icon: SuccessIcon, tone: 'text-success-foreground' },
      { name: 'WarningIcon', icon: WarningIcon, tone: 'text-warning-foreground' },
      { name: 'ErrorIcon', icon: ErrorIcon, tone: 'text-destructive-foreground' },
      { name: 'HelpIcon', icon: HelpIcon },
    ],
  },
]

function IconCell({ entry }: { entry: IconEntry }) {
  const Icon = entry.icon
  return (
    <div className="border-divider flex flex-col gap-3 p-4">
      <div className="flex items-center justify-between gap-2">
        <Icon
          className={entry.tone ? `${entry.tone} size-3.5 shrink-0` : 'text-foreground size-3.5 shrink-0'}
        />
        <Icon className={entry.tone ? `${entry.tone} size-5 shrink-0` : 'text-foreground size-5 shrink-0'} />
      </div>
      <span className="text-muted-foreground truncate font-mono text-2xs">{entry.name}</span>
    </div>
  )
}

export function SpecimenIcons() {
  return (
    <PageBody width="wide">
      <div className="flex flex-col gap-6">
        {GROUPS.map((group) => (
          <Section key={group.title} title={group.title} description={group.description}>
            <Panel>
              <div className="divide-divider grid grid-cols-2 divide-x divide-y sm:grid-cols-3 md:grid-cols-5">
                {group.icons.map((entry) => (
                  <IconCell key={entry.name} entry={entry} />
                ))}
              </div>
            </Panel>
          </Section>
        ))}
      </div>
    </PageBody>
  )
}
