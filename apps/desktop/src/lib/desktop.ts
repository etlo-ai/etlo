import type { Connection } from '../../electron/connections'
import type { DiscoveredEngine } from '../../electron/discovery'
import type { EngineLimitsRequest, EngineLimitsState } from '../../electron/engine-limits'
import type { LocalMcpServerState } from '../../electron/local-mcp-server'
import type { SharingRequest, SharingState } from '../../electron/sharing'
import type { EngineInfo } from '../../electron/sidecar'
import type { TailscalePeer, TailscaleStatus } from '../../electron/tailscale'
import type {
  ExistingTheme,
  ImportChoice,
  KeepUndo,
  ThemeImport,
  ThemeKeep,
} from '../../electron/theme-store'
import type { UpdateState } from '../../electron/updater'
import { DISCONNECT_URL } from '~shared/remote-shell'
import type { Theme, ThemeAppearance } from '@etlo/theme'
import type { ThemeChoices, ThemesState } from '~shared/theme-choices'

export type {
  Connection,
  DiscoveredEngine,
  EngineLimitsRequest,
  EngineLimitsState,
  ExistingTheme,
  ImportChoice,
  KeepUndo,
  LocalMcpServerState,
  SharingRequest,
  SharingState,
  TailscalePeer,
  TailscaleStatus,
  ThemeImport,
  ThemeKeep,
  UpdateState,
}

export interface DesktopBridge {
  getEngine(): Promise<EngineInfo>
  onEngineChanged(listener: (engine: EngineInfo) => void): () => void
  getUser(): Promise<{ name: string }>
  openWorkspace(): Promise<void>
  openLogs(): Promise<void>
  showAbout(): void
  chooseFile(): Promise<string | null>
  getUpdate(): Promise<UpdateState>
  checkForUpdates(): Promise<UpdateState>
  onUpdate(listener: (state: UpdateState) => void): () => void
  installUpdate(): void
  connections: {
    list(): Promise<Connection[]>
    remove(url: string): Promise<void>
    open(url: string): Promise<void>
  }
  tailscale: {
    status(): Promise<TailscaleStatus>
  }
  discovery: {
    list(): Promise<DiscoveredEngine[]>
    onChanged(listener: (engines: DiscoveredEngine[]) => void): () => void
  }
  themes: {
    state(): Promise<ThemesState>
    onChanged(listener: (state: ThemesState) => void): () => void
    save(theme: Theme, images?: Record<string, Uint8Array>): Promise<Theme>
    keep(theme: Theme): Promise<ThemeKeep>
    undoKeep(receipt: string): Promise<KeepUndo>
    image(id: string, appearance: ThemeAppearance): Promise<string | null>
    duplicate(id: string): Promise<Theme>
    delete(folder: string): Promise<void>
    openFolder(folder: string): Promise<void>
    export(id: string): Promise<boolean>
    chooseImport(): Promise<ThemeImport | null>
    import(file: string, choice: ImportChoice): Promise<Theme>
    setChoices(choices: ThemeChoices): void
  }
  sharing: {
    get(): Promise<SharingState>
    set(request: SharingRequest): Promise<void>
  }
  localMcpServer: {
    get(): Promise<LocalMcpServerState>
    set(enabled: boolean): Promise<LocalMcpServerState>
  }
  engineLimits: {
    get(): Promise<EngineLimitsState>
    set(request: EngineLimitsRequest): Promise<EngineLimitsState>
  }
}

export const desktop: DesktopBridge | undefined = window.etlo

export const embedded = !desktop && /\bElectron\//.test(navigator.userAgent)

export function disconnect() {
  location.href = DISCONNECT_URL
}

export const thisComputer = navigator.userAgent.includes('Mac') ? 'This Mac' : 'This computer'

const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]']

export function isLocalHost(hostname: string) {
  return LOCAL_HOSTS.includes(hostname)
}

export function machineName(hostname: string) {
  if (/^[\d.]+$/.test(hostname) || hostname.includes(':')) return hostname
  const dot = hostname.indexOf('.')
  return dot === -1 ? hostname : hostname.slice(0, dot)
}
