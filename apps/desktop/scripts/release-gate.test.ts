import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  checkReleaseGap,
  createShellDeps,
  evaluateReleaseGate,
  isShippableFile,
  parseLatestCiRun,
  parseLatestPublishedRelease,
  readReleaseGateEnv,
  type ReleaseGateDeps,
  type ReleaseGateEnv,
  runReleaseGate,
} from './release-gate'

// git: a hook sets GIT_DIR and GIT_INDEX_FILE to the repository being committed, and git commands here would act on it.
const repositoryVariables = (await Bun.$`git rev-parse --local-env-vars`.text()).split('\n').filter(Boolean)
for (const name of repositoryVariables) delete process.env[name]

const REPO_ROOT = new URL('../../..', import.meta.url).pathname
const WORKFLOWS_DIR = join(REPO_ROOT, '.github/workflows')
const SIX_HOURS_SECONDS = 21_600

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function git(dir: string, ...args: string[]) {
  return Bun.$`git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false ${args}`
    .cwd(dir)
    .quiet()
}

async function createTempDir(prefix: string) {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

describe('shippable file filter', () => {
  test('excludes docs, markdown, workflow, agent, license, and deploy files', () => {
    for (const file of [
      '',
      'README.md',
      'CHANGELOG.md',
      'apps/desktop/DESIGN.md',
      'packages/theme/src/built-in/scenes/README.md',
      'docs/adr/0001-example.md',
      'docs/diagram.svg',
      '.github/workflows/release.yml',
      '.agents/skills/launch-app/SKILL.md',
      '.claude/settings.json',
      'LICENSE',
      'deploy/Dockerfile',
    ]) {
      expect(isShippableFile(file)).toBe(false)
    }
  })

  test('includes desktop, engine, package, and manifest files', () => {
    for (const file of [
      'apps/desktop/src/App.tsx',
      'apps/desktop/scripts/release.ts',
      'packages/engine/src/http/server.ts',
      'packages/theme/src/built-in.ts',
      'package.json',
      'bun.lock',
    ]) {
      expect(isShippableFile(file)).toBe(true)
    }
  })
})

describe('GitHub API JSON parsers', () => {
  test('selects the latest non-draft release', () => {
    const payload = JSON.stringify([
      { tag_name: 'v0.1.38', draft: true, published_at: null },
      { tag_name: 'v0.1.37', draft: false, published_at: '2026-12-10T13:58:07Z' },
      { tag_name: 'v0.1.36', draft: false, published_at: '2026-12-09T10:00:00Z' },
    ])
    expect(parseLatestPublishedRelease(payload)).toEqual({
      tagName: 'v0.1.37',
      publishedAt: '2026-12-10T13:58:07Z',
    })
  })

  test('returns undefined when no published releases exist', () => {
    expect(parseLatestPublishedRelease('[]')).toBeUndefined()
    expect(
      parseLatestPublishedRelease(JSON.stringify([{ tag_name: 'v0.1.0', draft: true, published_at: null }])),
    ).toBeUndefined()
  })

  test('parses workflow runs with nested metadata without breaking on braces', () => {
    const payload = JSON.stringify({
      total_count: 1,
      workflow_runs: [
        {
          id: 48748612042,
          status: 'completed',
          conclusion: 'success',
          head_commit: { message: 'Fix {braces} in JSON payload' },
          repository: { full_name: 'etlo-ai/etlo', nested: { ok: true } },
        },
      ],
    })
    expect(parseLatestCiRun(payload)).toEqual({ status: 'completed', conclusion: 'success' })
  })

  test('handles in-progress and missing CI runs', () => {
    const inProgress = JSON.stringify({
      total_count: 1,
      workflow_runs: [{ status: 'in_progress', conclusion: null }],
    })
    expect(parseLatestCiRun(inProgress)).toEqual({ status: 'in_progress', conclusion: null })
    expect(parseLatestCiRun(JSON.stringify({ total_count: 0, workflow_runs: [] }))).toBeUndefined()
  })

  test('rejects malformed API responses', () => {
    expect(() => parseLatestPublishedRelease('{}')).toThrow()
    expect(() => parseLatestCiRun('[]')).toThrow()
  })
})

describe('release gate evaluation', () => {
  const headSha = 'e602092f140135af7d8460d8d180619d491200f0'
  const publishedAt = '2026-12-10T14:00:00Z'
  const publishedMs = Date.parse(publishedAt)

  test('allows manual workflow_dispatch with force or dry_run regardless of other gates', () => {
    const forced = evaluateReleaseGate({
      eventName: 'workflow_dispatch',
      force: true,
      dryRun: false,
      headSha,
      nowMs: publishedMs + 60_000,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      latestRelease: { tagName: 'v0.1.37', publishedAt },
      changedFiles: ['README.md'],
      ciRun: { status: 'completed', conclusion: 'failure' },
    })
    expect(forced).toEqual({
      release: true,
      sha: headSha,
      reason: 'Manual dispatch with force=true dry_run=false; proceeding.',
    })

    const dryRun = evaluateReleaseGate({
      eventName: 'workflow_dispatch',
      force: false,
      dryRun: true,
      headSha,
      nowMs: publishedMs + 60_000,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
    })
    expect(dryRun.release).toBe(true)
  })

  test('enforces all gates on scheduled runs and non-forced manual dispatches', () => {
    const scheduled = evaluateReleaseGate({
      eventName: 'schedule',
      force: true,
      dryRun: true,
      headSha,
      nowMs: publishedMs + 60_000,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      latestRelease: { tagName: 'v0.1.37', publishedAt },
    })
    expect(scheduled.release).toBe(false)
    expect(scheduled.reason).toContain('6h minimum gap')

    const manualUnforced = evaluateReleaseGate({
      eventName: 'workflow_dispatch',
      force: false,
      dryRun: false,
      headSha,
      nowMs: publishedMs + 60_000,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      latestRelease: { tagName: 'v0.1.37', publishedAt },
    })
    expect(manualUnforced.release).toBe(false)
  })

  test('skips within minimum release gap and proceeds once elapsed', () => {
    expect(
      checkReleaseGap({ tagName: 'v0.1.37', publishedAt }, publishedMs + 5 * 3600 * 1000, SIX_HOURS_SECONDS),
    ).toEqual({
      blocked: true,
      reason: 'Skipping: latest release v0.1.37 was published 18000s ago (60m until 6h minimum gap).',
    })

    expect(
      checkReleaseGap({ tagName: 'v0.1.37', publishedAt }, publishedMs + 6 * 3600 * 1000, SIX_HOURS_SECONDS),
    ).toEqual({ blocked: false })
  })

  test('skips when only non-shippable files changed since the last tag', () => {
    const decision = evaluateReleaseGate({
      eventName: 'schedule',
      force: false,
      dryRun: false,
      headSha,
      nowMs: publishedMs + 7 * 3600 * 1000,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      latestRelease: { tagName: 'v0.1.37', publishedAt },
      changedFiles: ['README.md', '.github/workflows/release.yml', 'deploy/Dockerfile'],
      ciRun: { status: 'completed', conclusion: 'success' },
    })
    expect(decision.release).toBe(false)
    expect(decision.reason).toContain('no shippable app or engine changes since v0.1.37')
  })

  test('waits until CI completes with success', () => {
    const base = {
      eventName: 'schedule',
      force: false,
      dryRun: false,
      headSha,
      nowMs: publishedMs + 7 * 3600 * 1000,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      latestRelease: { tagName: 'v0.1.37', publishedAt },
      changedFiles: ['apps/desktop/src/App.tsx'],
    }

    expect(evaluateReleaseGate({ ...base, ciRun: undefined }).release).toBe(false)
    expect(evaluateReleaseGate({ ...base, ciRun: { status: 'in_progress', conclusion: null } }).release).toBe(
      false,
    )
    expect(
      evaluateReleaseGate({ ...base, ciRun: { status: 'completed', conclusion: 'failure' } }).release,
    ).toBe(false)

    const ready = evaluateReleaseGate({ ...base, ciRun: { status: 'completed', conclusion: 'success' } })
    expect(ready).toEqual({
      release: true,
      sha: headSha,
      reason: `Release gate passed for ${headSha} (previous: v0.1.37).`,
    })
  })

  test('allows initial release with no prior tags once CI passes', () => {
    const ready = evaluateReleaseGate({
      eventName: 'schedule',
      force: false,
      dryRun: false,
      headSha,
      nowMs: publishedMs,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      ciRun: { status: 'completed', conclusion: 'success' },
    })
    expect(ready).toEqual({
      release: true,
      sha: headSha,
      reason: `Release gate passed for ${headSha} (previous: none).`,
    })
  })
})

describe('runReleaseGate integration', () => {
  test('reads git diff against a real temp repo and writes release and sha to GITHUB_OUTPUT', async () => {
    const repoDir = await createTempDir('etlo-release-gate-repo-')
    const outputFile = join(repoDir, 'github-output.txt')
    await writeFile(outputFile, '')

    await git(repoDir, 'init', '-q', '-b', 'main')
    await writeFile(join(repoDir, 'README.md'), '# etlo\n')
    await git(repoDir, 'add', 'README.md')
    await git(repoDir, 'commit', '-q', '-m', 'Initial commit')
    await git(repoDir, 'tag', 'v0.1.37')

    await writeFile(join(repoDir, 'app.ts'), 'export const version = 2\n')
    await git(repoDir, 'add', 'app.ts')
    await git(repoDir, 'commit', '-q', '-m', 'Ship feature')

    const shellDeps = createShellDeps(repoDir)
    const headSha = await shellDeps.getHeadSha()
    const logs: string[] = []
    const deps: ReleaseGateDeps = {
      ...shellDeps,
      async fetchReleasesJson() {
        return JSON.stringify([{ tag_name: 'v0.1.37', draft: false, published_at: '2026-12-10T10:00:00Z' }])
      },
      async fetchCiRunsJson(_repo, sha) {
        expect(sha).toBe(headSha)
        return JSON.stringify({
          total_count: 1,
          workflow_runs: [{ status: 'completed', conclusion: 'success' }],
        })
      },
      log(line) {
        logs.push(line)
      },
    }

    const env: ReleaseGateEnv = {
      eventName: 'schedule',
      repo: 'etlo-ai/etlo',
      force: false,
      dryRun: false,
      minReleaseGapSeconds: SIX_HOURS_SECONDS,
      githubOutputPath: outputFile,
      nowMs: Date.parse('2026-12-11T07:05:39Z'),
    }

    const decision = await runReleaseGate(env, deps)
    expect(decision.release).toBe(true)
    expect(decision.sha).toBe(headSha)
    expect(logs).toEqual([`Release gate passed for ${headSha} (previous: v0.1.37).`])
    expect(await readFile(outputFile, 'utf8')).toBe(`release=true\nsha=${headSha}\n`)
  })

  test('fails fast without querying CI when only docs changed', async () => {
    const repoDir = await createTempDir('etlo-release-gate-docs-')
    await git(repoDir, 'init', '-q', '-b', 'main')
    await writeFile(join(repoDir, 'README.md'), 'v1\n')
    await git(repoDir, 'add', 'README.md')
    await git(repoDir, 'commit', '-q', '-m', 'Initial commit')
    await git(repoDir, 'tag', 'v0.1.37')

    await writeFile(join(repoDir, 'README.md'), 'v2\n')
    await git(repoDir, 'add', 'README.md')
    await git(repoDir, 'commit', '-q', '-m', 'Update README')

    let ciFetched = false
    const shellDeps = createShellDeps(repoDir)
    const decision = await runReleaseGate(
      {
        eventName: 'schedule',
        repo: 'etlo-ai/etlo',
        force: false,
        dryRun: false,
        minReleaseGapSeconds: SIX_HOURS_SECONDS,
        nowMs: Date.parse('2026-12-11T07:05:39Z'),
      },
      {
        ...shellDeps,
        async fetchReleasesJson() {
          return JSON.stringify([{ tag_name: 'v0.1.37', draft: false, published_at: '2026-12-10T10:00:00Z' }])
        },
        fetchCiRunsJson() {
          ciFetched = true
          return Promise.resolve('{}')
        },
        log() {},
      },
    )

    expect(decision.release).toBe(false)
    expect(ciFetched).toBe(false)
  })

  test('parses environment variables and rejects invalid gap values', () => {
    const env = readReleaseGateEnv({
      EVENT_NAME: 'schedule',
      REPO: 'etlo-ai/etlo',
      FORCE: 'false',
      DRY_RUN: 'true',
      MIN_RELEASE_GAP_SECONDS: '3600',
      GITHUB_OUTPUT: '/tmp/out',
    })
    expect(env.eventName).toBe('schedule')
    expect(env.repo).toBe('etlo-ai/etlo')
    expect(env.force).toBe(false)
    expect(env.dryRun).toBe(true)
    expect(env.minReleaseGapSeconds).toBe(3600)
    expect(env.githubOutputPath).toBe('/tmp/out')

    expect(() => readReleaseGateEnv({ MIN_RELEASE_GAP_SECONDS: 'not-a-number' })).toThrow()
  })
})

interface WorkflowStep {
  name?: string
  uses?: string
  with?: Record<string, unknown>
  run?: string
}

interface WorkflowJob {
  steps?: WorkflowStep[]
}

interface WorkflowFile {
  jobs?: Record<string, WorkflowJob>
}

function stripGithubExpressions(script: string): string {
  return script.replace(/\$\{\{[\s\S]*?\}\}/g, 'GHA_EXPR')
}

describe('GitHub workflow shell hygiene', () => {
  test('release workflow delegates gate evaluation to release-gate.ts and pins release-mac to its verified SHA', async () => {
    const raw = await readFile(join(WORKFLOWS_DIR, 'release.yml'), 'utf8')
    const workflow = Bun.YAML.parse(raw) as WorkflowFile
    const gateStep = workflow.jobs?.['should-release']?.steps?.find(
      (step) => step.name === 'Evaluate release gate',
    )
    expect(gateStep?.run?.trim()).toBe('bun apps/desktop/scripts/release-gate.ts')

    const checkoutStep = workflow.jobs?.['release-mac']?.steps?.find((step) =>
      step.uses?.startsWith('actions/checkout@'),
    )
    expect(checkoutStep?.with?.['ref']).toBe("${{ needs.should-release.outputs.sha || 'main' }}")
  })

  test('every workflow run block parses cleanly in bash and avoids unquoted braces inside ${...}', async () => {
    const entries = (await readdir(WORKFLOWS_DIR)).filter((name) => /\.ya?ml$/.test(name)).sort()
    expect(entries.length).toBeGreaterThan(0)

    const nestedBraceExpansion = /\$\{[^}\n]*\{[^}\n]*\}\}/
    for (const entry of entries) {
      const raw = await readFile(join(WORKFLOWS_DIR, entry), 'utf8')
      const workflow = Bun.YAML.parse(raw) as WorkflowFile
      for (const [jobName, job] of Object.entries(workflow.jobs ?? {})) {
        for (const step of job.steps ?? []) {
          if (!step.run) continue
          const sanitized = stripGithubExpressions(step.run)
          expect(sanitized, `${entry} / ${jobName} / ${step.name ?? 'step'}`).not.toMatch(
            nestedBraceExpansion,
          )
          const check = Bun.spawnSync(['bash', '-n', '-c', sanitized], { stderr: 'pipe' })
          const stderr = new TextDecoder().decode(check.stderr)
          expect(check.exitCode, `${entry} / ${jobName} / ${step.name ?? 'step'}: ${stderr}`).toBe(0)
        }
      }
    }
  })
})
