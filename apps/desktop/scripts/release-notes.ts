import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { errorMessage, redact } from '@etlo/connector-sdk'

const NOTES_MODEL = 'opus'
const OPENAI_NOTES_MODEL = 'gpt-5.4'
const OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions'
const NOTES_HUNG_AFTER_MS = 5 * 60_000
const MAX_HIGHLIGHTS = 7

const INSTRUCTIONS = `You write the release notes an Etlo user sees when the desktop app updates. Etlo builds local-first dashboards: connectors pull data from services into DuckDB on the user's machine, SQL models transform it, and dashboards show the results.

The input is every merge into main since the previous release, numbered in brackets. Each says what changed, often followed by internal bookkeeping (code review rounds, ticket and spec numbers, "code review waived"). Ignore the bookkeeping.

Write up to 7 highlights. Give a change a highlight only when users would notice it: something they can do that they could not before, a limitation they hit in normal use that is gone, a common task that is faster or takes fewer steps, or a fix where work was lost or a core task could not be finished (a sync that failed, hung or ran out of memory). Group merges that deliver the same outcome. Seven is a ceiling, not a target: stop when the qualifying changes run out, even at zero.

Each highlight has a label of one to three words naming the feature in the words the app uses, and one short sentence of at most 12 words: what the user can do, or what works, written as an instruction or a plain statement. The style, from another app's notes: "Filter Usage totals by provider and model.", "Schedule a task to run once at a specific date and time.", "Respond to delegated child approvals directly from the parent conversation." Say the outcome, not how or why it works: no "now", no "so ..." or "because ..." clause, no implementation details (module names, table internals, ticket numbers), no hype, no em dashes.

Then list, under "smaller", the numbers of the other merges a user could notice: routine fixes and polish that don't earn a highlight. Leave out internal work entirely: refactors, tests, docs, specs, tickets, reviews, tooling.

Last, under "changes", say every merge again, internal work included, one line each with its number, for the release's full list of changes. A line is at most 10 words, like a pull request title: what changed, starting lowercase, no final period, none of the bookkeeping. The style, from another app's list: "keep the model picker in place when its label changes", "look up pull request clone URLs on the pull request's host", "avoid unused history reads during thread waits".

Return "highlights", each with "label" (plain text, no final period), "detail" (one sentence ending in a period) and "merges" (the numbers of every merge it covers), "smaller", and "changes", each with "merge" (its number) and "line".`

const NOTES_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    highlights: {
      type: 'array',
      maxItems: MAX_HIGHLIGHTS,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          label: { type: 'string' },
          detail: { type: 'string' },
          merges: { type: 'array', items: { type: 'integer' } },
        },
        required: ['label', 'detail', 'merges'],
      },
    },
    smaller: { type: 'array', items: { type: 'integer' } },
    changes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: { merge: { type: 'integer' }, line: { type: 'string' } },
        required: ['merge', 'line'],
      },
    },
  },
  required: ['highlights', 'smaller', 'changes'],
}

// OpenAI: strict json_schema rejects array maxItems, so the limit is enforced in summaryFrom.
const OPENAI_NOTES_SCHEMA = {
  ...NOTES_SCHEMA,
  properties: {
    ...NOTES_SCHEMA.properties,
    highlights: {
      type: 'array',
      items: NOTES_SCHEMA.properties.highlights.items,
    },
  },
}

interface Highlight {
  label: string
  detail: string
}

export interface Summary {
  highlights: Highlight[]
  smaller: number
  changes: string[]
}

export interface MergeRange {
  since: string
  changes: string[]
}

export interface ReleaseNotes extends MergeRange {
  markdown: string
}

export interface GitHubRelease {
  notes?: string
  merges?: MergeRange
  downloads: Download[]
}

export interface Download {
  name: string
  url: string
}

const MERGE_PREFIX = /^Merge [^:]+: /
const RELEASE_COMMIT_SUBJECT = /^Release \d+\.\d+\.\d+$/

function changeFromMergeSubject(subject: string) {
  return subject.replace(MERGE_PREFIX, '')
}

export async function previousReleaseTag(cwd: string, version: string) {
  const described =
    await Bun.$`git describe --tags --abbrev=0 --match ${'v[0-9]*'} --exclude ${`v${version}`} HEAD`
      .cwd(cwd)
      .nothrow()
      .quiet()
  return described.exitCode === 0 ? described.text().trim() : undefined
}

export async function mergedSince(cwd: string, tag: string) {
  const merges = await Bun.$`git log --merges --first-parent --reverse --format=%s ${`${tag}..HEAD`}`
    .cwd(cwd)
    .text()
  const mergeSubjects = merges.split('\n').filter(Boolean).map(changeFromMergeSubject)
  if (mergeSubjects.length > 0) return mergeSubjects
  const direct = await Bun.$`git log --first-parent --no-merges --reverse --format=%s ${`${tag}..HEAD`}`
    .cwd(cwd)
    .text()
  return direct.split('\n').filter((subject) => Boolean(subject) && !RELEASE_COMMIT_SUBJECT.test(subject))
}

export async function mergeRange(cwd: string, version: string): Promise<MergeRange | undefined> {
  const since = await previousReleaseTag(cwd, version)
  return since ? { since, changes: await mergedSince(cwd, since) } : undefined
}

export interface OpenAISummarizeOptions {
  apiKey: string
  model?: string
  fetchFn?: (url: string, init?: RequestInit) => Promise<Response>
}

export async function summarizeWithOpenAI(
  changes: string[],
  options: OpenAISummarizeOptions,
): Promise<Summary> {
  const input = changes.map((change, i) => `[${i + 1}] ${change}`).join('\n')
  const model = options.model ?? (process.env.ETLO_RELEASE_NOTES_MODEL || OPENAI_NOTES_MODEL)
  const fetchFn = options.fetchFn ?? fetch
  const response = await fetchFn(OPENAI_CHAT_COMPLETIONS_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${options.apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: INSTRUCTIONS },
        { role: 'user', content: input },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'release_notes',
          strict: true,
          schema: OPENAI_NOTES_SCHEMA,
        },
      },
    }),
    signal: AbortSignal.timeout(NOTES_HUNG_AFTER_MS),
  })
  const text = await response.text()
  if (!response.ok) {
    const detail = redact(openAIErrorDetail(text), { apiKey: options.apiKey })
    throw new Error(`OpenAI API returned ${response.status}: ${detail}`)
  }
  const payload = JSON.parse(text) as { choices?: { message?: { content?: unknown } }[] }
  const content = payload.choices?.[0]?.message?.content
  if (typeof content !== 'string' || !content.trim()) {
    throw new Error('OpenAI returned an empty release notes response')
  }
  return summaryFrom({ structured_output: JSON.parse(content) }, changes)
}

function openAIErrorDetail(body: string) {
  try {
    const parsed = JSON.parse(body) as { error?: { message?: unknown } }
    if (typeof parsed.error?.message === 'string' && parsed.error.message.trim()) {
      return parsed.error.message.trim()
    }
  } catch {}
  return body.trim().slice(0, 300) || 'unknown error'
}

async function summarizeWithClaude(changes: string[]): Promise<Summary> {
  const input = changes.map((change, i) => `[${i + 1}] ${change}`).join('\n')
  const cwd = await mkdtemp(join(tmpdir(), 'etlo-release-notes-'))
  try {
    const proc = Bun.spawn(
      [
        'claude',
        '--print',
        '--model',
        NOTES_MODEL,
        '--output-format',
        'json',
        '--json-schema',
        JSON.stringify(NOTES_SCHEMA),
        '--system-prompt',
        INSTRUCTIONS,
        '--tools',
        '',
        '--setting-sources',
        '',
        '--no-session-persistence',
      ],
      {
        cwd,
        env: loginEnv(),
        stdin: new Blob([input]),
        stdout: 'pipe',
        stderr: 'pipe',
        timeout: NOTES_HUNG_AFTER_MS,
      },
    )
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    if (code !== 0) throw new Error(`claude exited with ${code}: ${(err || out).trim()}`)
    return summaryFrom(JSON.parse(out), changes)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

async function summarize(changes: string[]): Promise<Summary> {
  const openAIKey = process.env.OPENAI_API_KEY?.trim()
  if (openAIKey) return summarizeWithOpenAI(changes, { apiKey: openAIKey })
  return summarizeWithClaude(changes)
}

// Claude Code: with ANTHROPIC_API_KEY set, the CLI bills the API rather than the login.
function loginEnv() {
  const { ANTHROPIC_API_KEY: _apiKey, ...env } = process.env
  return env
}

export function summaryFrom(result: unknown, changes: string[]): Summary {
  const output = (result as { structured_output?: unknown }).structured_output as
    | { highlights?: unknown; smaller?: unknown; changes?: unknown }
    | undefined
  if (!output || !Array.isArray(output.highlights) || !Array.isArray(output.smaller)) {
    throw new Error("claude's result has no highlights and smaller lists")
  }
  const highlights = (output.highlights as { label?: unknown; detail?: unknown; merges?: unknown }[]).slice(
    0,
    MAX_HIGHLIGHTS,
  )
  const covered = new Set<number>()
  const listed = highlights.map((highlight) => {
    if (typeof highlight.label !== 'string' || typeof highlight.detail !== 'string') {
      throw new Error("a highlight in claude's result has no label or detail")
    }
    for (const merge of Array.isArray(highlight.merges) ? highlight.merges : []) covered.add(merge)
    return { label: highlight.label.trim(), detail: highlight.detail.trim() }
  })
  const smaller = new Set(
    (output.smaller as unknown[]).filter(
      (merge): merge is number =>
        typeof merge === 'number' &&
        Number.isInteger(merge) &&
        merge >= 1 &&
        merge <= changes.length &&
        !covered.has(merge),
    ),
  )
  return { highlights: listed, smaller: smaller.size, changes: shortChanges(output.changes, changes) }
}

function shortChanges(lines: unknown, changes: string[]) {
  const byMerge = new Map<unknown, unknown>()
  for (const entry of Array.isArray(lines) ? (lines as { merge?: unknown; line?: unknown }[]) : []) {
    byMerge.set(entry?.merge, entry?.line)
  }
  return changes.map((change, i) => {
    const line = byMerge.get(i + 1)
    const short = typeof line === 'string' ? line.trim().replace(/\.$/, '') : ''
    return short || change
  })
}

export function formatNotes(summary: Pick<Summary, 'highlights' | 'smaller'>) {
  const bullets = summary.highlights.map((highlight) => `- **${highlight.label}.** ${highlight.detail}`)
  const plural = summary.smaller === 1 ? 'fix or improvement' : 'fixes and improvements'
  const smaller =
    summary.smaller === 0
      ? undefined
      : bullets.length === 0
        ? `${summary.smaller} ${plural}.`
        : `Plus ${summary.smaller} more ${plural}.`
  const parts = [bullets.join('\n'), smaller].filter(Boolean)
  return parts.length === 0
    ? 'Behind-the-scenes work only; nothing you would notice changed.'
    : parts.join('\n\n')
}

const CHANGELOG_HEADER = `# Changelog

What changed in each release of Etlo, newest first. \`bun run release\` writes each entry from the merges since the
release before, and installed apps show the same notes with the update.
`

export function addToChangelog(changelog: string | undefined, version: string, date: string, notes: string) {
  const entry = `## ${version} · ${date}\n\n${notes}\n`
  const existing = changelog ?? CHANGELOG_HEADER
  const firstEntry = existing.indexOf('\n## ')
  if (firstEntry === -1) return `${existing.trimEnd()}\n\n${entry}`
  return `${existing.slice(0, firstEntry + 1)}${entry}\n${existing.slice(firstEntry + 1)}`
}

export function githubReleaseBody(release: GitHubRelease) {
  const links = release.downloads.map((file) => `[${file.name}](${file.url})`).join(' · ')
  const parts = [
    release.notes,
    links && `**Download:** ${links}`,
    release.merges && foldedMerges(release.merges),
  ]
  const shown = parts.filter(Boolean)
  const body = shown.length === 0 ? 'This release has no notes.' : shown.join('\n\n')
  return `${body}\n`
}

function foldedMerges(merges: MergeRange) {
  if (merges.changes.length === 0) return undefined
  const list = merges.changes.map((change) => `- ${change}`).join('\n')
  return `<details>\n<summary>Every merge since ${merges.since}</summary>\n\n${list}\n\n</details>`
}

export async function writeReleaseNotes(cwd: string, version: string): Promise<ReleaseNotes | undefined> {
  const range = await mergeRange(cwd, version)
  if (!range) {
    console.log('No earlier release tag, so this release has no notes.')
    return undefined
  }
  const { since, changes } = range
  if (changes.length === 0) {
    console.log(`Nothing was merged since ${since}, so this release has no notes.`)
    return undefined
  }
  const openAIKey = process.env.OPENAI_API_KEY?.trim()
  const modelLabel = openAIKey ? process.env.ETLO_RELEASE_NOTES_MODEL || OPENAI_NOTES_MODEL : NOTES_MODEL
  console.log(`Writing release notes from ${changes.length} changes since ${since} (${modelLabel})…`)
  let summary: Summary
  try {
    summary = await summarize(changes)
  } catch (error) {
    const hint = openAIKey
      ? 'Check OPENAI_API_KEY and OpenAI API availability, or release without notes with --no-notes.'
      : 'Check that `claude` runs and is logged in (or set OPENAI_API_KEY), or release without notes with --no-notes.'
    throw new Error(`Writing the release notes failed: ${errorMessage(error)}. ${hint}`, { cause: error })
  }
  const markdown = formatNotes(summary)
  console.log(`\n${markdown}\n`)
  return { markdown, since, changes: summary.changes }
}
