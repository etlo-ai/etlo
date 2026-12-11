import { appendFile } from 'node:fs/promises'

const DEFAULT_MIN_RELEASE_GAP_SECONDS = 21_600
const NON_SHIPPABLE_PREFIXES = ['docs/', '.github/', '.agents/', '.claude/', 'deploy/'] as const

export interface PublishedRelease {
  tagName: string
  publishedAt: string | null
}

export interface CiRun {
  status: string | null
  conclusion: string | null
}

export interface ReleaseGateInput {
  eventName: string
  force: boolean
  dryRun: boolean
  headSha: string
  nowMs: number
  minReleaseGapSeconds: number
  latestRelease?: PublishedRelease
  changedFiles?: readonly string[]
  ciRun?: CiRun
}

export interface ReleaseGateDecision {
  release: boolean
  sha: string
  reason: string
}

export interface ReleaseGateEnv {
  eventName: string
  repo: string
  force: boolean
  dryRun: boolean
  minReleaseGapSeconds: number
  githubOutputPath?: string
  nowMs: number
}

export interface ReleaseGateDeps {
  getHeadSha: () => Promise<string>
  fetchReleasesJson: (repo: string) => Promise<string>
  hasLocalTag: (tag: string) => Promise<boolean>
  diffFilesSinceTag: (tag: string) => Promise<string[]>
  fetchCiRunsJson: (repo: string, headSha: string) => Promise<string>
  writeGithubOutput?: (path: string, content: string) => Promise<void>
  log?: (line: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readOptionalString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function isShippableFile(file: string): boolean {
  if (file.length === 0) return false
  if (file === 'LICENSE' || file.endsWith('.md')) return false
  return !NON_SHIPPABLE_PREFIXES.some((prefix) => file.startsWith(prefix))
}

export function parseLatestPublishedRelease(rawJson: string): PublishedRelease | undefined {
  const parsed: unknown = JSON.parse(rawJson)
  if (!Array.isArray(parsed)) {
    throw new Error('Expected GitHub releases API response to be a JSON array.')
  }
  for (const item of parsed) {
    if (!isRecord(item) || item['draft'] === true) continue
    const tagName = readOptionalString(item, 'tag_name')
    if (!tagName) continue
    return {
      tagName,
      publishedAt: readOptionalString(item, 'published_at'),
    }
  }
  return undefined
}

export function parseLatestCiRun(rawJson: string): CiRun | undefined {
  const parsed: unknown = JSON.parse(rawJson)
  if (!isRecord(parsed)) {
    throw new Error('Expected GitHub workflow runs API response to be a JSON object.')
  }
  const runs = parsed['workflow_runs']
  if (!Array.isArray(runs) || runs.length === 0) return undefined
  const first = runs[0]
  if (!isRecord(first)) return undefined
  return {
    status: readOptionalString(first, 'status'),
    conclusion: readOptionalString(first, 'conclusion'),
  }
}

export function isManualBypass(eventName: string, force: boolean, dryRun: boolean): boolean {
  return eventName === 'workflow_dispatch' && (force || dryRun)
}

export function checkReleaseGap(
  latestRelease: PublishedRelease | undefined,
  nowMs: number,
  minReleaseGapSeconds: number,
): { blocked: true; reason: string } | { blocked: false } {
  if (!latestRelease?.publishedAt) return { blocked: false }
  const publishedMs = Date.parse(latestRelease.publishedAt)
  if (!Number.isFinite(publishedMs)) {
    throw new Error(
      `Invalid published_at timestamp for ${latestRelease.tagName}: ${latestRelease.publishedAt}`,
    )
  }
  const elapsedSeconds = Math.floor((nowMs - publishedMs) / 1000)
  if (elapsedSeconds < minReleaseGapSeconds) {
    const remainingMinutes = Math.ceil((minReleaseGapSeconds - elapsedSeconds) / 60)
    return {
      blocked: true,
      reason: `Skipping: latest release ${latestRelease.tagName} was published ${elapsedSeconds}s ago (${remainingMinutes}m until 6h minimum gap).`,
    }
  }
  return { blocked: false }
}

function checkShippableChanges(
  latestRelease: PublishedRelease | undefined,
  changedFiles: readonly string[] | undefined,
): string | undefined {
  if (!latestRelease || changedFiles === undefined) return undefined
  if (changedFiles.some(isShippableFile)) return undefined
  return `Skipping: no shippable app or engine changes since ${latestRelease.tagName}.`
}

function checkCiStatus(headSha: string, ciRun: CiRun | undefined): string | undefined {
  const ciStatus = ciRun?.status ?? 'none'
  const ciConclusion = ciRun?.conclusion ?? 'none'
  if (ciStatus === 'completed' && ciConclusion === 'success') return undefined
  return `Skipping: waiting for green CI on ${headSha} (status=${ciStatus}, conclusion=${ciConclusion}).`
}

export function evaluateReleaseGate(input: ReleaseGateInput): ReleaseGateDecision {
  const {
    eventName,
    force,
    dryRun,
    headSha,
    nowMs,
    minReleaseGapSeconds,
    latestRelease,
    changedFiles,
    ciRun,
  } = input

  if (isManualBypass(eventName, force, dryRun)) {
    return {
      release: true,
      sha: headSha,
      reason: `Manual dispatch with force=${force} dry_run=${dryRun}; proceeding.`,
    }
  }

  const gap = checkReleaseGap(latestRelease, nowMs, minReleaseGapSeconds)
  if (gap.blocked) return { release: false, sha: headSha, reason: gap.reason }

  const shippableBlock = checkShippableChanges(latestRelease, changedFiles)
  if (shippableBlock) return { release: false, sha: headSha, reason: shippableBlock }

  const ciBlock = checkCiStatus(headSha, ciRun)
  if (ciBlock) return { release: false, sha: headSha, reason: ciBlock }

  const previous = latestRelease ? latestRelease.tagName : 'none'
  return {
    release: true,
    sha: headSha,
    reason: `Release gate passed for ${headSha} (previous: ${previous}).`,
  }
}

export function readReleaseGateEnv(env: Record<string, string | undefined>): ReleaseGateEnv {
  const rawGap = env['MIN_RELEASE_GAP_SECONDS']
  const parsedGap = rawGap ? Number(rawGap) : DEFAULT_MIN_RELEASE_GAP_SECONDS
  if (!Number.isFinite(parsedGap) || parsedGap < 0) {
    throw new Error(`Invalid MIN_RELEASE_GAP_SECONDS: ${rawGap}`)
  }
  const repo = env['REPO']?.trim() ?? ''
  return {
    eventName: env['EVENT_NAME']?.trim() ?? '',
    repo,
    force: env['FORCE'] === 'true',
    dryRun: env['DRY_RUN'] === 'true',
    minReleaseGapSeconds: parsedGap,
    githubOutputPath: env['GITHUB_OUTPUT']?.trim() || undefined,
    nowMs: Date.now(),
  }
}

function formatGithubOutput(decision: ReleaseGateDecision): string {
  return `release=${decision.release}\nsha=${decision.sha}\n`
}

async function emitDecision(
  decision: ReleaseGateDecision,
  githubOutputPath: string | undefined,
  deps: Pick<ReleaseGateDeps, 'writeGithubOutput' | 'log'>,
): Promise<ReleaseGateDecision> {
  ;(deps.log ?? console.log)(decision.reason)
  if (githubOutputPath) {
    const write = deps.writeGithubOutput ?? ((path, content) => appendFile(path, content, 'utf8'))
    await write(githubOutputPath, formatGithubOutput(decision))
  }
  return decision
}

export async function runReleaseGate(
  env: ReleaseGateEnv,
  deps: ReleaseGateDeps,
): Promise<ReleaseGateDecision> {
  const headSha = (await deps.getHeadSha()).trim()
  if (!headSha) throw new Error('Could not resolve HEAD commit SHA.')

  if (isManualBypass(env.eventName, env.force, env.dryRun)) {
    const decision = evaluateReleaseGate({
      eventName: env.eventName,
      force: env.force,
      dryRun: env.dryRun,
      headSha,
      nowMs: env.nowMs,
      minReleaseGapSeconds: env.minReleaseGapSeconds,
    })
    return emitDecision(decision, env.githubOutputPath, deps)
  }

  if (!env.repo) throw new Error('REPO environment variable is required.')

  const latestRelease = parseLatestPublishedRelease(await deps.fetchReleasesJson(env.repo))
  const gap = checkReleaseGap(latestRelease, env.nowMs, env.minReleaseGapSeconds)
  if (gap.blocked) {
    return emitDecision({ release: false, sha: headSha, reason: gap.reason }, env.githubOutputPath, deps)
  }

  let changedFiles: string[] | undefined
  if (latestRelease && (await deps.hasLocalTag(latestRelease.tagName))) {
    changedFiles = await deps.diffFilesSinceTag(latestRelease.tagName)
    if (!changedFiles.some(isShippableFile)) {
      const decision = evaluateReleaseGate({
        eventName: env.eventName,
        force: env.force,
        dryRun: env.dryRun,
        headSha,
        nowMs: env.nowMs,
        minReleaseGapSeconds: env.minReleaseGapSeconds,
        latestRelease,
        changedFiles,
      })
      return emitDecision(decision, env.githubOutputPath, deps)
    }
  }

  const ciRun = parseLatestCiRun(await deps.fetchCiRunsJson(env.repo, headSha))
  const decision = evaluateReleaseGate({
    eventName: env.eventName,
    force: env.force,
    dryRun: env.dryRun,
    headSha,
    nowMs: env.nowMs,
    minReleaseGapSeconds: env.minReleaseGapSeconds,
    latestRelease,
    changedFiles,
    ciRun,
  })
  return emitDecision(decision, env.githubOutputPath, deps)
}

export function createShellDeps(cwd: string): ReleaseGateDeps {
  return {
    async getHeadSha() {
      return (await Bun.$`git rev-parse HEAD`.cwd(cwd).text()).trim()
    },
    async fetchReleasesJson(repo) {
      return await Bun.$`gh api ${`repos/${repo}/releases?per_page=20`}`.cwd(cwd).text()
    },
    async hasLocalTag(tag) {
      const result = await Bun.$`git rev-parse --verify --quiet ${`refs/tags/${tag}`}`
        .cwd(cwd)
        .nothrow()
        .quiet()
      return result.exitCode === 0
    },
    async diffFilesSinceTag(tag) {
      const output = await Bun.$`git -c core.quotePath=false diff --name-only ${`${tag}..HEAD`}`
        .cwd(cwd)
        .text()
      return output.split('\n').filter(Boolean)
    },
    async fetchCiRunsJson(repo, headSha) {
      return await Bun.$`gh api ${`repos/${repo}/actions/workflows/ci.yml/runs?head_sha=${headSha}&event=push&per_page=5`}`
        .cwd(cwd)
        .text()
    },
  }
}

if (import.meta.main) {
  await runReleaseGate(readReleaseGateEnv(process.env), createShellDeps(process.cwd()))
}
