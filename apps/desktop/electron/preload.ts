import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Connection } from './connections'
import type { DiscoveredEngine } from './discovery'
import type { EngineLimitsRequest, EngineLimitsState } from './engine-limits'
import type { LocalMcpServerState } from './local-mcp-server'
import type { SharingRequest, SharingState } from './sharing'
import type { EngineInfo } from './sidecar'
import type { TailscaleStatus } from './tailscale'
import type { ImportChoice, KeepUndo, ThemeImport, ThemeKeep } from './theme-store'
import type { Theme, ThemeAppearance } from '@etlo/theme'
import type { ThemeChoices, ThemesState } from '../shared/theme-choices'
import type { DesktopBridge, UpdateState } from '../src/lib/desktop'

// Electron: ipcRenderer.invoke rejects with "Error invoking remote method 'x': Error: <message>"; the renderer
// shows messages to the user, so only the message crosses.
async function invoke<T>(channel: string, ...args: unknown[]) {
  try {
    return (await ipcRenderer.invoke(channel, ...args)) as T
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(message.replace(/^Error invoking remote method '[^']*': (?:[A-Za-z]*Error: )?/, ''), {
      cause: error,
    })
  }
}

function on(channel: string, listener: (value: unknown) => void) {
  const handler = (_event: IpcRendererEvent, value: unknown) => listener(value)
  ipcRenderer.on(channel, handler)
  return () => void ipcRenderer.removeListener(channel, handler)
}

contextBridge.exposeInMainWorld('etlo', {
  getEngine: () => invoke<EngineInfo>('etlo:engine'),
  onEngineChanged: (listener: (engine: EngineInfo) => void) =>
    on('etlo:engine-changed', (engine) => listener(engine as EngineInfo)),
  getUser: () => invoke<{ name: string }>('etlo:user'),
  openWorkspace: () => invoke<void>('etlo:open-workspace'),
  openLogs: () => invoke<void>('etlo:open-logs'),
  showAbout: () => ipcRenderer.send('etlo:about'),
  chooseFile: () => invoke<string | null>('etlo:choose-file'),
  getUpdate: () => invoke<UpdateState>('etlo:update-state'),
  checkForUpdates: () => invoke<UpdateState>('etlo:update-check'),
  onUpdate: (listener: (state: UpdateState) => void) =>
    on('etlo:update', (state) => listener(state as UpdateState)),
  installUpdate: () => ipcRenderer.send('etlo:update-install'),
  connections: {
    list: () => invoke<Connection[]>('etlo:connections-list'),
    remove: (url: string) => invoke<void>('etlo:connections-remove', url),
    open: (url: string) => invoke<void>('etlo:connections-open', url),
  },
  tailscale: {
    status: () => invoke<TailscaleStatus>('etlo:tailscale-status'),
  },
  discovery: {
    list: () => invoke<DiscoveredEngine[]>('etlo:discovery-list'),
    onChanged: (listener: (engines: DiscoveredEngine[]) => void) =>
      on('etlo:discovery-changed', (engines) => listener(engines as DiscoveredEngine[])),
  },
  themes: {
    state: () => invoke<ThemesState>('etlo:themes-state'),
    onChanged: (listener: (state: ThemesState) => void) =>
      on('etlo:themes-changed', (state) => listener(state as ThemesState)),
    save: (theme: Theme, images?: Record<string, Uint8Array>) =>
      invoke<Theme>('etlo:themes-save', theme, images),
    keep: (theme: Theme) => invoke<ThemeKeep>('etlo:themes-keep', theme),
    undoKeep: (receipt: string) => invoke<KeepUndo>('etlo:themes-undo-keep', receipt),
    image: (id: string, appearance: ThemeAppearance) =>
      invoke<string | null>('etlo:themes-image', id, appearance),
    duplicate: (id: string) => invoke<Theme>('etlo:themes-duplicate', id),
    delete: (folder: string) => invoke<void>('etlo:themes-delete', folder),
    openFolder: (folder: string) => invoke<void>('etlo:themes-open-folder', folder),
    export: (id: string) => invoke<boolean>('etlo:themes-export', id),
    chooseImport: () => invoke<ThemeImport | null>('etlo:themes-choose-import'),
    import: (file: string, choice: ImportChoice) => invoke<Theme>('etlo:themes-import', file, choice),
    setChoices: (choices: ThemeChoices) => ipcRenderer.send('etlo:themes-set-choices', choices),
  },
  sharing: {
    get: () => invoke<SharingState>('etlo:sharing-get'),
    set: (request: SharingRequest) => invoke<void>('etlo:sharing-set', request),
  },
  localMcpServer: {
    get: () => invoke<LocalMcpServerState>('etlo:local-mcp-server-get'),
    set: (enabled: boolean) => invoke<LocalMcpServerState>('etlo:local-mcp-server-set', enabled),
  },
  engineLimits: {
    get: () => invoke<EngineLimitsState>('etlo:engine-limits-get'),
    set: (request: EngineLimitsRequest) => invoke<EngineLimitsState>('etlo:engine-limits-set', request),
  },
} satisfies DesktopBridge)
