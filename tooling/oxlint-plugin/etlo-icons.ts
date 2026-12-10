import type { ImportDeclaration } from 'estree'
import type { Rule } from './index.ts'

const ETLO_REPLACEMENTS: Record<string, string> = {
  TableIcon: 'TableIcon',
  DatabaseIcon: 'DataIcon',
  GaugeIcon: 'MetricsIcon',
  PlugIcon: 'ConnectorsIcon',
  HistoryIcon: 'HistoryIcon',
  UsersIcon: 'CommunityIcon or MembersIcon',
  FolderOpenIcon: 'WorkspaceIcon',
  FolderIcon: 'WorkspaceIcon',
  LayoutDashboardIcon: 'DashboardIcon',
  FileTextIcon: 'DocumentIcon',
  FileCogIcon: 'DocumentIcon',
  FileCodeIcon: 'ModelIcon',
  TerminalIcon: 'SqlIcon',
  GitBranchIcon: 'LineageIcon',
  NetworkIcon: 'LineageIcon',
  GitMergeIcon: 'DerivedIcon',
  ShieldAlertIcon: 'ModelCheckAlertIcon',
  ChartColumnIcon: 'BarChartIcon',
  BarChart3Icon: 'BarChartIcon',
  ChartLineIcon: 'LineChartIcon',
  FilterIcon: 'FilterIcon',
  ListFilterIcon: 'FilterIcon',
  PaletteIcon: 'StyleIcon',
  SunMoonIcon: 'AppearanceIcon',
  SettingsIcon: 'SettingsIcon',
  SlidersHorizontalIcon: 'SettingsIcon',
  KeyIcon: 'KeyIcon',
  KeyRoundIcon: 'KeyIcon',
  Columns3Icon: 'DataSettingsIcon',
  LayoutGridIcon: 'CardsIcon',
  PanelLeftIcon: 'SidebarPanelIcon',
  PanelRightIcon: 'AgentPanelIcon',
  Columns2Icon: 'SplitDiffIcon',
  Rows2Icon: 'UnifiedDiffIcon',
  SquareMenuIcon: 'ChatContextIcon',
  ServerIcon: 'EngineIcon',
  CalendarIcon: 'CalendarIcon',
  CalendarRangeIcon: 'CalendarRangeIcon',
  ScanSearchIcon: 'ExploreIcon',
  Rows3Icon: 'RowsIcon',
  InfoIcon: 'InfoIcon',
  CircleCheckIcon: 'SuccessIcon',
  CheckCircle2Icon: 'SuccessIcon',
  TriangleAlertIcon: 'WarningIcon',
  CircleAlertIcon: 'ErrorIcon',
  OctagonXIcon: 'ErrorIcon',
  XCircleIcon: 'ErrorIcon',
  CircleHelpIcon: 'HelpIcon',
  CopyIcon: 'CopyIcon',
  DownloadIcon: 'DownloadIcon',
  ImageIcon: 'ImageIcon',
  Maximize2Icon: 'ExpandIcon',
}

const LUCIDE_ALIASES: Record<string, string> = {
  MoreHorizontalIcon: 'EllipsisIcon',
}

function importedName(specifier: ImportDeclaration['specifiers'][number]): string | undefined {
  if (specifier.type !== 'ImportSpecifier') return undefined
  if (specifier.imported.type === 'Identifier') return specifier.imported.name
  return typeof specifier.imported.value === 'string' ? specifier.imported.value : undefined
}

export const etloIcons: Rule = {
  create(context) {
    return {
      ImportDeclaration(node: ImportDeclaration) {
        if (node.source.value !== 'lucide-react') return
        for (const specifier of node.specifiers) {
          const name = importedName(specifier)
          if (!name) continue
          const etlo = ETLO_REPLACEMENTS[name]
          if (etlo) {
            context.report({
              node: specifier,
              message: `Import \`${etlo}\` from \`~/components/icons\` instead of \`${name}\` from \`lucide-react\`.`,
            })
            continue
          }
          const alias = LUCIDE_ALIASES[name]
          if (alias) {
            context.report({
              node: specifier,
              message: `Import \`${alias}\` from \`lucide-react\` instead of its alias \`${name}\`.`,
            })
          }
        }
      },
    }
  },
}
