import type { Subprocess } from 'bun'
import { errorMessage, formatDuration } from '@etlo/connector-sdk'
import type { Logger } from '../../shared/log.ts'
import type { SignInId } from '../../shared/types.ts'
import type { CliDownloads, DownloadStatus, SignInSetup, SignInStatus } from './downloads.ts'
import { type CliProcesses, lastLine, plainText } from './processes.ts'
import type { CliRun, HeldRun, ProviderCli, RunPurpose } from './sign-ins.ts'

export interface CliLoginsOptions {
  downloads: CliDownloads
  clis: Record<SignInId, ProviderCli>
  processes: CliProcesses
  run: (id: SignInId, purpose: RunPurpose) => Promise<HeldRun>
  use: (id: SignInId) => Promise<void>
  log: Logger
}

export type ReadSetup = Extract<
  SignInSetup,
  { state: 'signed_in' | 'signed_in_without_plan' | 'signed_out' | 'failed' }
>

type Begin = 'use' | 'log_in'

interface Attempt {
  begin: Begin
  login?: Subprocess
  link?: string
  cancelled: boolean
  done: Promise<void>
}

type LoginEnd =
  | { kind: 'exited'; code: number; lastLine: string | undefined }
  | { kind: 'timed_out'; afterMs: number }

const GLANCE_MS = 60_000
const OUTPUT_GRACE_MS = 1000

export class CliLogins {
  private readonly attempts = new Map<SignInId, Attempt>()
  private readonly known = new Map<SignInId, Promise<ReadSetup>>()
  private readonly expired = new Set<SignInId>()
  private readonly glances = new Map<SignInId, { at: number; reading: Promise<ReadSetup | undefined> }>()

  constructor(private readonly options: CliLoginsOptions) {}

  async statuses(inUse: SignInId | null): Promise<SignInStatus[]> {
    const downloads = await this.options.downloads.statuses()
    return Promise.all(downloads.map((download) => this.withSignIn(download, inUse)))
  }

  start(id: SignInId) {
    return this.begin(id, 'use')
  }

  logIn(id: SignInId) {
    return this.begin(id, 'log_in')
  }

  async cancel(id: SignInId) {
    const attempt = this.attempts.get(id)
    if (attempt) {
      this.stop(attempt)
      await attempt.done
    }
    return this.statusOf(id)
  }

  async requirePlan(id: SignInId) {
    const known = this.known.get(id) ?? this.read(id)
    const setup = await known
    if (setup.state === 'signed_in') return
    const { name } = this.options.clis[id]
    throw new Error(`Sign in to ${name} again from the chat, or use an API key, to run the agent`)
  }

  signedOut(id: SignInId) {
    this.expired.add(id)
    this.known.set(id, Promise.resolve({ state: 'signed_out' }))
  }

  async close() {
    const attempts = [...this.attempts.values()]
    for (const attempt of attempts) this.stop(attempt)
    const logins = attempts.filter((attempt) => attempt.login)
    await Promise.all(logins.map((attempt) => attempt.done))
  }

  private async begin(id: SignInId, begin: Begin) {
    const other = [...this.attempts.keys()].find((running) => running !== id)
    if (other) {
      throw new Error(`Finish or cancel the ${this.options.clis[other].name} sign-in before starting another`)
    }
    if (!this.attempts.has(id)) {
      const attempt: Attempt = { begin, cancelled: false, done: Promise.resolve() }
      this.attempts.set(id, attempt)
      try {
        await this.options.downloads.start(id)
      } catch (error) {
        this.attempts.delete(id)
        throw error
      }
      attempt.done = this.attempt(id, attempt).finally(() => this.attempts.delete(id))
    }
    return this.statusOf(id)
  }

  private async statusOf(id: SignInId) {
    const statuses = await this.statuses(null)
    const status = statuses.find((candidate) => candidate.id === id)
    if (!status) throw new Error(`Sign-in "${id}" isn't offered on this computer; use an API key instead`)
    return status
  }

  private async withSignIn(download: DownloadStatus, inUse: SignInId | null): Promise<SignInStatus> {
    const { id } = download
    if (download.state !== 'downloaded') return download
    const attempt = this.attempts.get(id)
    if (attempt?.login) return { id, state: 'signing_in', ...(attempt.link ? { link: attempt.link } : {}) }
    if (attempt) return { id, state: 'checking' }
    const known = this.known.get(id) ?? (id === inUse ? this.read(id) : undefined)
    const setup = await (known ?? this.glance(id))
    return setup ? { id, ...setup } : download
  }

  private glance(id: SignInId) {
    const kept = this.glances.get(id)
    if (kept && Date.now() - kept.at < GLANCE_MS) return kept.reading
    const reading = this.readInPassing(id)
    this.glances.set(id, { at: Date.now(), reading })
    return reading
  }

  private async readInPassing(id: SignInId) {
    try {
      const setup = await this.readSignIn(id)
      if (setup.state === 'failed') {
        this.options.log.warn(`reading the ${id} sign-in failed: ${setup.message}`)
      }
      return setup.state === 'signed_in' ? setup : undefined
    } catch (error) {
      this.options.log.warn(`reading the ${id} sign-in failed: ${errorMessage(error)}`)
      return undefined
    }
  }

  private stop(attempt: Attempt) {
    attempt.cancelled = true
    if (attempt.login) this.options.processes.stop(attempt.login.pid)
  }

  private async attempt(id: SignInId, attempt: Attempt) {
    try {
      const executable = await this.downloaded(id)
      if (!executable || attempt.cancelled) return
      if (attempt.begin === 'use' && !this.expired.has(id)) {
        const before = await this.read(id)
        if (attempt.cancelled) return
        if (before.state === 'signed_in') await this.options.use(id)
        if (before.state !== 'signed_out') return
      }
      if (attempt.cancelled) return
      const end = await this.login(id, attempt)
      await this.afterLogin(id, end, attempt)
    } catch (error) {
      this.known.set(id, Promise.resolve(failure(errorMessage(error))))
    }
  }

  private async downloaded(id: SignInId) {
    const onDisk = await this.options.downloads.executable(id)
    if (onDisk) return onDisk
    await this.options.downloads.settled(id)
    return this.options.downloads.executable(id)
  }

  private async afterLogin(id: SignInId, end: LoginEnd, attempt: Attempt) {
    const { name } = this.options.clis[id]
    if (end.kind === 'timed_out') {
      const message =
        `Signing in to ${name} took longer than ${formatDuration(end.afterMs)}, so it was stopped. ` +
        'Try again, or pick another way to run the agent.'
      this.known.set(id, Promise.resolve(failure(message)))
      return
    }
    const after = await this.read(id)
    if (attempt.cancelled) return
    if (after.state === 'signed_in') {
      this.expired.delete(id)
      await this.options.use(id)
      return
    }
    if (end.code !== 0) {
      const said = end.lastLine ? ` (${end.lastLine})` : ''
      this.known.set(id, Promise.resolve(failure(`Signing in to ${name} failed${said}. Try again.`)))
    }
  }

  private read(id: SignInId) {
    const reading = this.readSignIn(id).catch((error: unknown) => failure(errorMessage(error)))
    this.known.set(id, reading)
    return reading
  }

  private async readSignIn(id: SignInId): Promise<ReadSetup> {
    const held = await this.options.run(id, 'sign-in read')
    try {
      return await this.options.clis[id].readSignIn(held.run)
    } finally {
      await held.release()
    }
  }

  private async login(id: SignInId, attempt: Attempt): Promise<LoginEnd> {
    const held = await this.options.run(id, 'login')
    try {
      return await this.runLogin(id, attempt, held.run)
    } finally {
      await held.release()
    }
  }

  private async runLogin(id: SignInId, attempt: Attempt, run: CliRun) {
    const cli = this.options.clis[id]
    const child = this.options.processes.spawn([run.executable, ...cli.loginArgs], {
      cwd: run.cwd,
      env: run.env,
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
    })
    attempt.login = child
    let output = ''
    const reading = Promise.all(
      [child.stdout, child.stderr].map(async (stream) => {
        for await (const text of stream.pipeThrough(new TextDecoderStream())) {
          output += text
          attempt.link ??= signInLink(cli, output)
        }
      }),
    )
    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      this.options.processes.stop(child.pid)
    }, run.timeoutMs)
    const code = await child.exited
    clearTimeout(timer)
    attempt.login = undefined
    if (timedOut) return { kind: 'timed_out', afterMs: run.timeoutMs } satisfies LoginEnd
    await Promise.race([reading, Bun.sleep(OUTPUT_GRACE_MS)])
    return { kind: 'exited', code, lastLine: lastLine(output) } satisfies LoginEnd
  }
}

const failure = (message: string): ReadSetup => ({ state: 'failed', message })

function signInLink(cli: ProviderCli, output: string) {
  for (const match of plainText(output).matchAll(/https:\/\/\S+/g)) {
    const url = URL.parse(match[0])
    if (url && !url.username && !url.password && !url.hash && cli.signInPage(url)) return url.href
  }
  return undefined
}
