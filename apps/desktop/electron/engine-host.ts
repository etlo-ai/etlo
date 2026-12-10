import { dialog, type BrowserWindow } from 'electron'
import type { Discovery } from './discovery'
import { engineCommand, stdioProxyCommand } from './engine-command'
import {
  engineLimitsState,
  parseEngineLimitsRequest,
  readEngineLimitsPreference,
  writeEngineLimitsPreference,
  type EngineLimitsPreference,
} from './engine-limits'
import type { EngineLog } from './engine-log'
import {
  localMcpServerState,
  readLocalMcpServerPreference,
  withLocalMcpServer,
  writeLocalMcpServerPreference,
  type LocalMcpServerPreference,
} from './local-mcp-server'
import { RestartAllowance } from './restart-allowance'
import { lanMode, tailnetMode } from './share-modes'
import {
  readSharingPreference,
  writeSharingPreference,
  type SharingPreference,
  type SharingRequest,
  type SharingScope,
} from './sharing'
import { Sidecar } from './sidecar'
import { QUICK_TIMEOUT_MS, tailscaleStatus, type TailscaleStatus } from './tailscale'

const ENGINE_RESTARTS = 3
const ENGINE_RESTARTS_WITHIN_MS = 5 * 60_000

export interface EngineHostOptions {
  log: EngineLog
  discovery: Discovery
  workspace: string
  ui: string | undefined
  dev: boolean
  sharingFile: string
  localMcpServerFile: string
  engineLimitsFile: string
  activeWindow: () => BrowserWindow | undefined
  openLogsFolder: () => Promise<void>
}

export class EngineHost {
  readonly sidecar: Sidecar
  private localMcpServer: LocalMcpServerPreference
  private limitsPreference: EngineLimitsPreference

  constructor(private readonly options: EngineHostOptions) {
    this.localMcpServer = readLocalMcpServerPreference(options.localMcpServerFile)
    this.limitsPreference = readEngineLimitsPreference(options.engineLimitsFile)
    this.sidecar = new Sidecar({
      log: options.log,
      command: engineCommand({
        workspace: options.workspace,
        ui: options.ui,
        dev: options.dev,
        limits: () => this.limitsPreference,
      }),
      restarts: new RestartAllowance({
        restarts: ENGINE_RESTARTS,
        withinMs: ENGINE_RESTARTS_WITHIN_MS,
        nowMs: Date.now,
      }),
    })
    this.sidecar.onChange(() => this.announce())
    this.sidecar.onStopped(() => void this.offerStartAgain())
  }

  private async offerStartAgain() {
    const minutes = ENGINE_RESTARTS_WITHIN_MS / 60_000
    const dialogOptions: Electron.MessageBoxOptions = {
      type: 'error',
      message: 'The engine stopped',
      detail: `It stopped again after Etlo had started it ${ENGINE_RESTARTS} times within ${minutes} minutes, so Etlo stopped starting it. Dashboards and syncs wait until it runs. The logs folder has its log, which says why it stopped.`,
      buttons: ['Start Engine Again', 'Open Logs Folder'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    }
    for (;;) {
      const window = this.options.activeWindow()
      const { response } = window
        ? await dialog.showMessageBox(window, dialogOptions)
        : await dialog.showMessageBox(dialogOptions)
      if (response === 0) break
      await this.options.openLogsFolder()
    }
    this.sidecar
      .startAgain()
      .catch((error: Error) =>
        this.options.log.note('error', `Failed to start the engine again: ${error.message}`),
      )
  }

  private announce() {
    const { mode } = this.sidecar
    if (mode.shared && mode.scope === 'lan') this.options.discovery.advertise(mode.port)
    else void this.options.discovery.stopAdvertising()
  }

  async start() {
    const preference = readSharingPreference(this.options.sharingFile)
    const mode = await this.startMode(preference)
    return this.sidecar.start(withLocalMcpServer(mode, this.localMcpServer))
  }

  private async startMode(preference: SharingPreference) {
    const local = { shared: false as const }
    if (!preference.enabled) return local
    if (!this.options.ui) {
      this.options.log.note(
        'warn',
        'Sharing is on but no built renderer was found; starting for this app only',
      )
      return local
    }
    if (preference.scope !== 'tailnet') return lanMode()
    const tailscale = await tailscaleStatus({ timeoutMs: QUICK_TIMEOUT_MS })
    if (!tailscale.self) {
      this.options.log.note(
        'warn',
        'Sharing on the tailnet is on but Tailscale is not connected; starting for this app only. Turn sharing on again under Settings > Sharing once it is.',
      )
      return local
    }
    return tailnetMode(tailscale.self)
  }

  sharing() {
    const { mode } = this.sidecar
    if (!mode.shared) return { enabled: false, urls: [], encrypted: false }
    return { enabled: true, scope: mode.scope, urls: mode.origins, encrypted: mode.scope === 'tailnet' }
  }

  private async resolveShareScope(requested: SharingScope | undefined) {
    const tailscale: TailscaleStatus | undefined = requested === 'lan' ? undefined : await tailscaleStatus()
    const scope: SharingScope = requested ?? (tailscale?.self ? 'tailnet' : 'lan')
    const shared = scope === 'tailnet' ? tailnetMode(tailscale?.self) : lanMode()
    return { scope, shared }
  }

  async setSharing(request: SharingRequest) {
    const current = this.sidecar.mode
    if (!request.enabled) {
      if (!current.shared) return
      await this.sidecar.restart((running) => ({ shared: false, mcpPort: running.mcpPort }))
      writeSharingPreference(this.options.sharingFile, { enabled: false })
      return
    }
    if (!this.options.ui) {
      throw new Error(
        'Sharing needs the built renderer, which the engine serves to other machines. Run `bun run --cwd apps/desktop build` and start the app again.',
      )
    }
    const { scope, shared } = await this.resolveShareScope(request.scope)
    if (current.shared && current.scope === scope) return
    await this.sidecar.restart((running) => ({ ...shared, mcpPort: running.mcpPort }))
    writeSharingPreference(this.options.sharingFile, { enabled: true, scope })
  }

  async localMcpServerState() {
    const engine = await this.sidecar.engine.catch(() => undefined)
    return localMcpServerState(this.sidecar.mode, engine, stdioProxyCommand())
  }

  async setLocalMcpServer(enabled: boolean) {
    if (enabled !== (this.sidecar.mode.mcpPort !== undefined)) {
      const preference = { enabled }
      await this.sidecar.restart((running) => withLocalMcpServer(running, preference))
      writeLocalMcpServerPreference(this.options.localMcpServerFile, preference)
      this.localMcpServer = preference
    }
    return this.localMcpServerState()
  }

  engineLimits() {
    return engineLimitsState(this.limitsPreference)
  }

  async setEngineLimits(request: unknown) {
    const next = parseEngineLimitsRequest(request)
    const previous = this.limitsPreference
    this.limitsPreference = next
    try {
      await this.sidecar.restart((running) => running)
      writeEngineLimitsPreference(this.options.engineLimitsFile, next)
    } catch (error) {
      this.limitsPreference = previous
      throw error
    }
    return this.engineLimits()
  }
}
