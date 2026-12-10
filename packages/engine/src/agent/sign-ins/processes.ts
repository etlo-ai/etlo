import { spawn as nodeSpawn } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { SpawnedProcess, SpawnOptions } from '@anthropic-ai/claude-agent-sdk'
import type { Subprocess } from 'bun'

export interface CliProcessesOptions {
  dir: string
  killGraceMs?: number
  closeGraceMs?: number
}

const KILL_GRACE_MS = 2000
const CLOSE_GRACE_MS = 2000

const RECORDS = 'running'

export class CliProcesses {
  private readonly live = new Map<number, Promise<unknown>>()
  private readonly file: string
  private readonly closing = new AbortController()
  private readonly killGraceMs: number
  private readonly closeGraceMs: number

  constructor(private readonly options: CliProcessesOptions) {
    this.file = join(options.dir, RECORDS, `${process.pid}-${crypto.randomUUID()}`)
    this.killGraceMs = options.killGraceMs ?? KILL_GRACE_MS
    this.closeGraceMs = options.closeGraceMs ?? CLOSE_GRACE_MS
  }

  static endLeftovers({ dir }: CliProcessesOptions) {
    const folder = join(dir, RECORDS)
    let records: string[]
    try {
      records = readdirSync(folder)
    } catch {
      return
    }
    for (const record of records) {
      const enginePid = Number(record.split('-')[0])
      if (enginePid === process.pid || isRunning(enginePid)) continue
      const file = join(folder, record)
      // Windows: there is no ps to read a pid's command line with.
      if (process.platform !== 'win32') endRecorded(file, dir)
      rmSync(file, { force: true })
    }
  }

  get stopping() {
    return this.closing.signal
  }

  spawn<
    const In extends Bun.SpawnOptions.Writable,
    const Out extends Bun.SpawnOptions.Readable,
    const Err extends Bun.SpawnOptions.Readable,
  >(
    argv: string[],
    options: Omit<Bun.SpawnOptions.SpawnOptions<In, Out, Err>, 'detached'>,
  ): Subprocess<In, Out, Err> {
    const child = Bun.spawn(argv, { ...options, detached: process.platform !== 'win32' })
    this.added(child.pid, child.exited)
    return child
  }

  spawnForSdk(options: SpawnOptions, stderr: (text: string) => void): SpawnedProcess {
    const child = nodeSpawn(options.command, options.args, {
      cwd: options.cwd,
      env: options.env,
      signal: options.signal,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (text: string) => stderr(text))
    if (child.pid !== undefined) {
      const exited = new Promise((resolve) => child.once('close', resolve))
      this.added(child.pid, exited)
    }
    return child
  }

  stop(pid: number) {
    if (process.platform === 'win32') {
      Bun.spawn(['taskkill', '/pid', String(pid), '/T', '/F'], { stdout: 'ignore', stderr: 'ignore' })
      return
    }
    signalGroup(pid, 'SIGTERM')
    setTimeout(() => signalGroup(pid, 'SIGKILL'), this.killGraceMs).unref()
  }

  async close() {
    this.closing.abort()
    const exits = Promise.all(this.live.values())
    const exited = await Promise.race([
      exits.then(() => true),
      Bun.sleep(this.closeGraceMs).then(() => false),
    ])
    if (!exited) {
      for (const pid of this.live.keys()) this.stop(pid)
    }
    await exits
    rmSync(this.file, { force: true })
  }

  private added(pid: number, exited: Promise<unknown>) {
    const removed = exited.finally(() => {
      this.live.delete(pid)
      this.write()
    })
    this.live.set(pid, removed)
    this.write()
  }

  private write() {
    mkdirSync(join(this.options.dir, RECORDS), { recursive: true })
    writeFileSync(this.file, [...this.live.keys()].join('\n'))
  }
}

function isRunning(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function endRecorded(file: string, dir: string) {
  const text = readFileSync(file, 'utf8')
  // Node: process.kill of pid 0 signals the engine's own process group, and an empty line reads as 0.
  const pids = text
    .split('\n')
    .map(Number)
    .filter((pid) => Number.isSafeInteger(pid) && pid > 0)
  for (const pid of pids) {
    if (runsFrom(pid, dir)) signalGroup(pid, 'SIGKILL')
  }
}

function runsFrom(pid: number, dir: string) {
  const listed = Bun.spawnSync(['ps', '-ww', '-o', 'args=', '-p', String(pid)])
  return listed.stdout.toString().includes(`${dir}${sep}`)
}

function signalGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal)
  } catch {
    // Node: process.kill throws ESRCH once every process in the group has exited.
  }
}

// oxlint-disable-next-line no-control-regex -- terminal escapes start with the ESC control character
const TERMINAL_ESCAPES = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[A-Za-z]/g

export const plainText = (output: string) => output.replace(TERMINAL_ESCAPES, '')

export function lastLine(output: string) {
  const lines = plainText(output).split('\n')
  return lines
    .map((line) => line.trim())
    .filter(Boolean)
    .at(-1)
}

export async function withTimeout<T>(promise: Promise<T>, ms: number, message: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms)
  })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}
