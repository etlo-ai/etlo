import { spawn, type ChildProcess } from 'node:child_process'
import { setPriority } from 'node:os'
import { createInterface } from 'node:readline'
import type { SidecarMode } from './engine-args'
import type { EngineLog } from './engine-log'
import { ENGINE_READY_NOTE } from './engine-ready'
import type { RestartAllowance } from './restart-allowance'

type McpServerListening = { url: string } | { error: string }

export interface EngineInfo {
  url: string
  token: string
  mcp?: McpServerListening
}

export type { SidecarMode }

export interface EngineCommand {
  command: string
  args: string[]
  cwd: string | undefined
  env: NodeJS.ProcessEnv
  secretsKey: string
}

export interface SidecarOptions {
  log: Pick<EngineLog, 'note' | 'line'>
  command: (mode: SidecarMode) => Promise<EngineCommand>
  restarts: RestartAllowance
}

const TERM_AFTER_MS = 2_000
const KILL_AFTER_MS = 7_000
const NICENESS_BELOW_THE_UI = 5

function describeMode(mode: SidecarMode) {
  if (!mode.shared) return 'for this app only'
  return mode.scope === 'tailnet' ? 'shared on the tailnet' : 'shared on this network'
}

// Windows: a connection to 0.0.0.0 is refused, so a bind-all address becomes loopback for this app.
function localUrl(url: string) {
  const parsed = new URL(url)
  if (parsed.hostname === '0.0.0.0' || parsed.hostname === '[::]') parsed.hostname = '127.0.0.1'
  return parsed.href.replace(/\/$/, '')
}

type EngineState =
  | { kind: 'not-started' }
  | { kind: 'launched'; engine: Promise<EngineInfo> }
  | { kind: 'stopped' }
  | { kind: 'closed' }

const STOPPED_MESSAGE =
  'The engine stopped, and Etlo stopped starting it again after it kept stopping. Start it again from the dialog, or quit and reopen the app; the log is under Help > Open Logs Folder.'

export class Sidecar {
  private child: ChildProcess | undefined
  private state: EngineState = { kind: 'not-started' }
  private currentMode: SidecarMode = { shared: false }
  private busy: Promise<unknown> = Promise.resolve()
  private readonly askedToStop = new WeakSet<ChildProcess>()
  private readonly listeners = new Set<(engine: EngineInfo) => void>()
  private readonly stoppedListeners = new Set<() => void>()

  constructor(private readonly options: SidecarOptions) {}

  get engine() {
    return this.busy.then(() => {
      switch (this.state.kind) {
        case 'not-started':
          throw new Error('The engine has not been started')
        case 'stopped':
          throw new Error(STOPPED_MESSAGE)
        case 'closed':
          throw new Error('The engine was shut down because the app is quitting')
        case 'launched':
          return this.state.engine
      }
    })
  }

  get mode() {
    return this.currentMode
  }

  onChange(listener: (engine: EngineInfo) => void) {
    this.listeners.add(listener)
    return () => void this.listeners.delete(listener)
  }

  onStopped(listener: () => void) {
    this.stoppedListeners.add(listener)
    return () => void this.stoppedListeners.delete(listener)
  }

  start(mode: SidecarMode) {
    return this.enqueue(() => this.switchTo(mode, { shared: false, mcpPort: mode.mcpPort }))
  }

  restart(next: (current: SidecarMode) => SidecarMode) {
    return this.enqueue(() => this.switchTo(next(this.currentMode), this.currentMode))
  }

  startAgain() {
    this.options.restarts.renew()
    this.options.log.note('info', `Starting the engine again ${describeMode(this.currentMode)}, as asked`)
    return this.enqueue(async () => {
      await this.stop()
      const mode = this.currentMode
      try {
        this.notify(await this.launchTracked(mode))
      } catch (error) {
        this.options.log.note(
          'error',
          `Engine failed to start again ${describeMode(mode)}: ${(error as Error).message}`,
        )
        this.giveUp()
      }
    })
  }

  close() {
    this.state = { kind: 'closed' }
    return this.stop()
  }

  private stop() {
    const child = this.child
    if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
    this.askedToStop.add(child)
    return new Promise<void>((resolve) => {
      const term = setTimeout(() => child.kill('SIGTERM'), TERM_AFTER_MS)
      const kill = setTimeout(() => child.kill('SIGKILL'), KILL_AFTER_MS)
      term.unref()
      kill.unref()
      child.once('exit', () => {
        clearTimeout(term)
        clearTimeout(kill)
        resolve()
      })
      child.stdin?.end()
    })
  }

  private enqueue<T>(work: () => Promise<T>) {
    const run = this.busy.then(work)
    this.busy = run.catch(() => undefined)
    return run
  }

  private launchTracked(mode: SidecarMode) {
    const engine = this.launch(mode)
    if (this.state.kind !== 'closed') this.state = { kind: 'launched', engine }
    return engine
  }

  private recover(gone: ChildProcess) {
    void this.enqueue(async () => {
      if (this.state.kind === 'closed' || this.child !== gone) return
      await this.relaunch()
    })
  }

  private async relaunch() {
    const mode = this.currentMode
    const { log, restarts } = this.options
    while (restarts.take() === 'granted') {
      if (this.state.kind === 'closed') return
      log.note('info', `Starting the engine again ${describeMode(mode)}`)
      try {
        this.notify(await this.launchTracked(mode))
        return
      } catch (error) {
        log.note('error', `Engine failed to start again ${describeMode(mode)}: ${(error as Error).message}`)
      }
    }
    log.note(
      'error',
      `Engine kept stopping: ${restarts.restarts} restarts within ${restarts.withinMs / 60_000} minutes are spent`,
    )
    this.giveUp()
  }

  private giveUp() {
    if (this.state.kind === 'closed') return
    this.state = { kind: 'stopped' }
    this.options.log.note('error', 'Not starting the engine again until the user asks')
    for (const listener of this.stoppedListeners) listener()
  }

  private async switchTo(mode: SidecarMode, previous: SidecarMode) {
    await this.stop()
    try {
      const engine = await this.launchTracked(mode)
      this.currentMode = mode
      this.notify(engine)
      return engine
    } catch (error) {
      const reason = (error as Error).message
      this.options.log.note(
        'error',
        `Engine failed to start ${describeMode(mode)}: ${reason}; starting it ${describeMode(previous)} instead`,
      )
      let engine: EngineInfo
      try {
        engine = await this.launchTracked(previous)
      } catch (fallbackError) {
        throw new Error(
          `The engine could not start ${describeMode(mode)} (${reason}), and starting it ${describeMode(previous)} failed too (${(fallbackError as Error).message}). Quit and reopen the app; the log is under Help > Open Logs Folder.`,
          { cause: fallbackError },
        )
      }
      this.currentMode = previous
      this.notify(engine)
      throw new Error(
        `The engine could not start ${describeMode(mode)}: ${reason}. It is running ${describeMode(previous)} as before.`,
        { cause: error },
      )
    }
  }

  private notify(engine: EngineInfo) {
    for (const listener of this.listeners) listener(engine)
  }

  private async launch(mode: SidecarMode) {
    const { log } = this.options
    const { command, args, cwd, env, secretsKey } = await this.options.command(mode)
    if (this.state.kind === 'closed') throw new Error('The app is quitting, so the engine was not started')
    const child = spawn(command, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
    const { stdin, stdout, stderr } = child
    if (!stdin || !stdout || !stderr) {
      throw new Error('The engine process started without stdio pipes. Restart the app.')
    }
    this.child = child
    try {
      if (child.pid) setPriority(child.pid, NICENESS_BELOW_THE_UI)
    } catch {}
    stdin.on('error', (error) => log.note('error', `Engine stdin: ${error.message}`))
    stdin.write(`${secretsKey}\n`)
    let ready = false
    child.on('exit', (code, signal) => {
      const reason = signal ? `signal ${signal}` : `code ${code}`
      if (this.askedToStop.has(child)) {
        log.note('info', `Engine exited with ${reason} after the app stopped it`)
      } else if (!ready) {
        log.note('error', `Engine exited with ${reason} before it was ready`)
      } else {
        log.note('error', `Engine exited with ${reason} on its own`)
        this.recover(child)
      }
    })
    createInterface({ input: stderr }).on('line', (line) => log.line(line))

    return new Promise<EngineInfo>((resolve, reject) => {
      child.once('error', reject)
      child.once('exit', (code) =>
        reject(
          new Error(
            `The engine exited with code ${code} before it was ready; its log is under Help > Open Logs Folder.`,
          ),
        ),
      )
      createInterface({ input: stdout }).on('line', (line) => {
        if (!line.startsWith('ETLO_READY ')) {
          log.line(line)
          return
        }
        ready = true
        const info = JSON.parse(line.slice('ETLO_READY '.length)) as EngineInfo
        log.note('info', `${ENGINE_READY_NOTE}${info.url}, ${describeMode(mode)}`)
        if (info.mcp && 'error' in info.mcp) log.note('warn', info.mcp.error)
        const mcp = info.mcp ? { mcp: info.mcp } : {}
        resolve({ url: localUrl(info.url), token: info.token, ...mcp })
      })
    })
  }
}
