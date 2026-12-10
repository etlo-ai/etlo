import { createHash } from 'node:crypto'
import { chmod, lstat, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { errorMessage } from '@etlo/connector-sdk'
import type { SignInId } from '../../shared/types.ts'
import { cliEnvironment } from './environment.ts'
import {
  type CliBuild,
  type CliManifest,
  type CliProgram,
  type CliRelease,
  currentPlatform,
  PINNED_CLIS,
} from './manifest.ts'
import { lastLine } from './processes.ts'
import type { SignInNames } from './sign-ins.ts'

export type SignInSetup =
  | { state: 'not_downloaded' }
  | { state: 'downloading'; received: number; total: number }
  | { state: 'downloaded'; version: string }
  | { state: 'checking' }
  | { state: 'signing_in'; link?: string }
  | { state: 'signed_in'; email: string | null; plan: string | null }
  | { state: 'signed_in_without_plan'; why: string }
  | { state: 'signed_out' }
  | { state: 'failed'; message: string }

export type DownloadSetup = Extract<
  SignInSetup,
  { state: 'not_downloaded' | 'downloading' | 'downloaded' | 'failed' }
>

export type SignInStatus = { id: SignInId } & SignInSetup

export type DownloadStatus = { id: SignInId } & DownloadSetup

export interface CliDownloadsOptions {
  dir: string
  manifest?: CliManifest
  platform?: string
  stallTimeoutMs?: number
  clis: Record<SignInId, SignInNames>
}

export interface HeldCli {
  executable: string
  version: string
  release(): Promise<void>
}

const VERIFIED = '.verified'
const DOWNLOAD = 'download'
const STALL_TIMEOUT_MS = 60_000
const VERSION_TIMEOUT_MS = 10_000

type Job =
  | { state: 'downloading'; received: number; total: number; done: Promise<void> }
  | { state: 'failed'; message: string }

interface Pinned {
  release: CliRelease
  build: CliBuild
  label: string
}

interface Installed {
  version: string
  folder: string
  executable: string
}

interface OnDisk {
  installed: Installed | null
  outdated: boolean
}

export class CliDownloads {
  private readonly jobs = new Map<SignInId, Job>()
  private readonly holds = new Map<string, number>()
  private exclusive: Promise<unknown> = Promise.resolve()
  private readonly manifest: CliManifest
  private readonly platform: string
  private readonly stallTimeoutMs: number
  private readonly closing = new AbortController()

  constructor(private readonly options: CliDownloadsOptions) {
    this.manifest = options.manifest ?? PINNED_CLIS
    this.platform = options.platform ?? currentPlatform()
    this.stallTimeoutMs = options.stallTimeoutMs ?? STALL_TIMEOUT_MS
  }

  async statuses(): Promise<DownloadStatus[]> {
    const offered = this.offered()
    return Promise.all(offered.map((id) => this.statusOf(id)))
  }

  async start(id: SignInId): Promise<DownloadSetup> {
    const current = await this.status(id)
    if (current.state === 'downloading' || current.state === 'downloaded') return current
    this.beginDownload(id)
    return this.status(id)
  }

  async executable(id: SignInId) {
    const installed = await this.installed(id)
    return installed ? installed.executable : null
  }

  async hold(id: SignInId): Promise<HeldCli | null> {
    const installed = await this.take(id)
    if (!installed) return null
    const { release } = this.pinned(id)
    if (installed.version !== release.version) {
      this.beginDownload(id)
    } else {
      await this.deleteOlder(id)
    }
    let released = false
    return {
      executable: installed.executable,
      version: installed.version,
      release: async () => {
        if (released) return
        released = true
        this.letGo(installed.folder)
        await this.deleteOlder(id)
      },
    }
  }

  async settled(id: SignInId) {
    const job = this.jobs.get(id)
    if (job?.state === 'downloading') await job.done
  }

  async close() {
    this.closing.abort()
    const running = [...this.jobs.values()].flatMap((job) => (job.state === 'downloading' ? [job.done] : []))
    await Promise.all(running)
  }

  private offered() {
    const ids = Object.keys(this.manifest) as SignInId[]
    return ids.filter((id) => this.manifest[id]?.builds[this.platform] !== undefined)
  }

  private async statusOf(id: SignInId): Promise<DownloadStatus> {
    const setup = await this.status(id)
    return { id, ...setup }
  }

  async outdated(id: SignInId) {
    const { outdated } = await this.onDisk(id)
    return outdated
  }

  private async status(id: SignInId): Promise<DownloadSetup> {
    const before = this.jobs.get(id)
    const { installed, outdated } = await this.onDisk(id)
    if (installed) return { state: 'downloaded', version: installed.version }
    if (outdated && !before && !this.jobs.has(id)) this.beginDownload(id)
    const job = this.jobs.get(id) ?? before
    if (job?.state === 'downloading') {
      return { state: 'downloading', received: job.received, total: job.total }
    }
    if (job?.state === 'failed') return { state: 'failed', message: job.message }
    return { state: 'not_downloaded' }
  }

  private beginDownload(id: SignInId) {
    if (this.jobs.get(id)?.state === 'downloading') return
    const pinned = this.pinned(id)
    const total = downloadSize(pinned.build)
    const job: Job = { state: 'downloading', received: 0, total, done: Promise.resolve() }
    const downloaded = this.download(pinned, job).then(
      () => void this.jobs.delete(id),
      (error: unknown) => void this.jobs.set(id, { state: 'failed', message: errorMessage(error) }),
    )
    job.done = downloaded.then(() => this.deleteOlder(id))
    this.jobs.set(id, job)
  }

  private async installed(id: SignInId) {
    const { installed } = await this.onDisk(id)
    return installed
  }

  private async onDisk(id: SignInId): Promise<OnDisk> {
    const { release, build } = this.pinned(id)
    const marked = await this.marker(release)
    if (marked && marks(marked, release, build)) {
      const folder = this.versionFolder(release)
      const installed = { version: release.version, folder, executable: join(folder, build.executable) }
      return { installed, outdated: false }
    }
    const older = await this.olderVersions(release, build)
    const usable = older.filter((version) => Bun.semver.order(version.version, release.oldestUsable) >= 0)
    const newest = usable.sort((a, b) => Bun.semver.order(b.version, a.version))[0] ?? null
    const outdated = newest === null && (older.length > 0 || marked !== null)
    return { installed: newest, outdated }
  }

  private async olderVersions(release: CliRelease, build: CliBuild) {
    const cliFolder = join(this.options.dir, release.cli)
    const versions = await readdir(cliFolder).catch(() => [])
    const older: Installed[] = []
    for (const version of versions) {
      if (version === release.version) continue
      const folder = join(cliFolder, version)
      const marked = await stat(join(folder, VERIFIED)).catch(() => null)
      if (marked) older.push({ version, folder, executable: join(folder, build.executable) })
    }
    return older
  }

  private take(id: SignInId) {
    return this.exclusively(async () => {
      const installed = await this.installed(id)
      if (installed) this.holds.set(installed.folder, (this.holds.get(installed.folder) ?? 0) + 1)
      return installed
    })
  }

  private exclusively<T>(work: () => Promise<T>) {
    const done = this.exclusive.then(work)
    this.exclusive = done.catch(() => undefined)
    return done
  }

  private letGo(folder: string) {
    const left = (this.holds.get(folder) ?? 1) - 1
    if (left > 0) this.holds.set(folder, left)
    else this.holds.delete(folder)
  }

  private deleteOlder(id: SignInId) {
    const deleted = this.exclusively(async () => {
      const { release, build } = this.pinned(id)
      const verified = await this.verified(release, build)
      if (!verified) return
      const cliFolder = join(this.options.dir, release.cli)
      const versions = await readdir(cliFolder).catch(() => [])
      for (const version of versions) {
        const folder = join(cliFolder, version)
        if (version === release.version || this.holds.has(folder)) continue
        await rm(folder, { recursive: true, force: true })
      }
    })
    return deleted.catch(() => undefined)
  }

  private clearUnlessVerified(release: CliRelease, build: CliBuild) {
    return this.exclusively(async () => {
      const verified = await this.verified(release, build)
      if (!verified) await rm(this.versionFolder(release), { recursive: true, force: true })
      return verified
    })
  }

  private pinned(id: SignInId): Pinned {
    const release = this.manifest[id]
    const build = release?.builds[this.platform]
    if (!release || !build) {
      throw new Error(`Sign-in "${id}" isn't offered on this computer; use an API key instead`)
    }
    return { release, build, label: this.options.clis[id].cli }
  }

  private versionFolder(release: CliRelease) {
    return join(this.options.dir, release.cli, release.version)
  }

  private async verified(release: CliRelease, build: CliBuild) {
    const recorded = await this.marker(release)
    return recorded !== null && marks(recorded, release, build)
  }

  private async marker(release: CliRelease) {
    const text = await readFile(join(this.versionFolder(release), VERIFIED), 'utf8').catch(() => null)
    if (text === null) return null
    return JSON.parse(text) as Partial<ReturnType<typeof verifiedMarker>>
  }

  private async download(pinned: Pinned, job: Job & { state: 'downloading' }) {
    const { release, build } = pinned
    const folder = this.versionFolder(release)
    const already = await this.clearUnlessVerified(release, build)
    if (already) return
    await mkdir(folder, { recursive: true })
    try {
      for (const program of programsOf(build)) await this.downloadProgram(program, pinned.label, folder, job)
      await this.checkRuns(pinned, join(folder, build.executable))
      await writeAtomically(join(folder, VERIFIED), JSON.stringify(verifiedMarker(release, build)))
    } catch (error) {
      await this.clearUnlessVerified(release, build)
      throw error
    }
  }

  private async downloadProgram(program: CliProgram, label: string, folder: string, job: DownloadingJob) {
    const file = join(folder, DOWNLOAD)
    const before = job.received
    const sha256 = await this.fetchProgram(program, label, file, job)
    checkDownload(program, label, job.received - before, sha256)
    await unpack(program, label, file, folder)
  }

  private async fetchProgram(program: CliProgram, label: string, file: string, job: DownloadingJob) {
    const stall = new StallWatch(this.stallTimeoutMs)
    try {
      const body = await this.request(program, label, stall)
      return await write(body, file, { program, label, job, stall })
    } finally {
      stall.stop()
    }
  }

  private async request(program: CliProgram, label: string, stall: StallWatch) {
    let response: Response
    try {
      const signal = AbortSignal.any([this.closing.signal, stall.signal])
      response = await fetch(program.url, { signal })
    } catch (error) {
      if (stall.stalled) throw stalledError(label)
      throw new Error(
        `Couldn't download ${label} (${errorMessage(error)}). Check the connection and try again.`,
        { cause: error },
      )
    }
    stall.received()
    if (!response.ok || !response.body) {
      throw new Error(`Couldn't download ${label}: the server answered ${response.status}. Try again later.`)
    }
    return response.body
  }

  private async checkRuns({ release, label }: Pinned, executable: string) {
    const child = Bun.spawn([executable, '--version'], {
      env: cliEnvironment(process.env),
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: VERSION_TIMEOUT_MS,
    })
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    const code = await child.exited
    const deleted = 'so it was deleted. Try again; if it keeps failing, use an API key.'
    if (code !== 0) {
      const said = lastLine(stderr) ?? lastLine(stdout) ?? `exit code ${code}`
      throw new Error(`The downloaded ${label} didn't run (${said}), ${deleted}`)
    }
    if (!namesVersion(stdout, release.version)) {
      const said = lastLine(stdout) ?? 'nothing'
      throw new Error(
        `The downloaded ${label} said it is ${said}, not version ${release.version}, ${deleted}`,
      )
    }
  }
}

type DownloadingJob = Job & { state: 'downloading' }

interface Writing {
  program: CliProgram
  label: string
  job: DownloadingJob
  stall: StallWatch
}

function programsOf(build: CliBuild): CliProgram[] {
  return [build, ...(build.companions ?? [])]
}

function downloadSize(build: CliBuild) {
  return programsOf(build).reduce((total, program) => total + program.size, 0)
}

function verifiedMarker(release: CliRelease, build: CliBuild) {
  const companions = (build.companions ?? []).map((companion) => companion.sha256)
  return { version: release.version, sha256: build.sha256, companions }
}

async function writeAtomically(file: string, text: string) {
  const writing = `${file}.writing`
  await writeFile(writing, text)
  await rename(writing, file)
}

function marks(recorded: Partial<ReturnType<typeof verifiedMarker>>, release: CliRelease, build: CliBuild) {
  const expected = verifiedMarker(release, build)
  return recorded.sha256 === expected.sha256 && recorded.companions?.join() === expected.companions.join()
}

async function write(
  body: ReadableStream<Uint8Array>,
  file: string,
  { program, label, job, stall }: Writing,
) {
  const hash = createHash('sha256')
  const handle = await open(file, 'w', 0o600)
  let received = 0
  try {
    for await (const chunk of body) {
      stall.received()
      received += chunk.length
      job.received += chunk.length
      if (received > program.size) break
      hash.update(chunk)
      await handle.write(chunk)
    }
  } catch (error) {
    if (stall.stalled) throw stalledError(label)
    throw new Error(
      `The ${label} download broke off (${errorMessage(error)}). Check the connection and try again.`,
      { cause: error },
    )
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

function checkDownload(program: CliProgram, label: string, received: number, sha256: string) {
  if (received === program.size && sha256 === program.sha256) return
  throw new Error(
    `The ${label} download didn't match the checksum this version of Etlo expects, so it was deleted. ` +
      'Try again; if it keeps failing, use an API key.',
  )
}

async function unpack(program: CliProgram, label: string, file: string, folder: string) {
  const executable = join(folder, program.executable)
  if (program.tarEntry === undefined) {
    await rename(file, executable)
  } else {
    // Bun: Bun.Archive doesn't read from a file (a BunFile fails with ReadError), so the download is read whole.
    const bytes = await Bun.file(file).bytes()
    const archive = new Bun.Archive(bytes)
    await archive.extract(folder, { glob: program.tarEntry })
    await rm(file)
    const entry = join(folder, program.tarEntry)
    const stats = await lstat(entry).catch(() => null)
    if (!stats?.isFile()) {
      throw new Error(`The ${label} download didn't hold its program. Try again later, or use an API key.`)
    }
    await rename(entry, executable)
  }
  await chmod(executable, 0o755)
}

function namesVersion(output: string, version: string) {
  const escaped = version.replaceAll('.', '\\.')
  return new RegExp(`(^|[^0-9.])${escaped}([^0-9.]|$)`).test(output)
}

function stalledError(label: string) {
  return new Error(
    `The ${label} download stopped receiving data, so it was stopped. Check the connection and try again.`,
  )
}

class StallWatch {
  private readonly controller = new AbortController()
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly timeoutMs: number) {
    this.received()
  }

  get signal() {
    return this.controller.signal
  }

  get stalled() {
    return this.controller.signal.aborted
  }

  received() {
    clearTimeout(this.timer)
    this.timer = setTimeout(() => this.controller.abort(), this.timeoutMs)
  }

  stop() {
    clearTimeout(this.timer)
  }
}
