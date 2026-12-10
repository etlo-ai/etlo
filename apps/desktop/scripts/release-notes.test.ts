import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  addToChangelog,
  formatNotes,
  githubReleaseBody,
  mergedSince,
  previousReleaseTag,
  summaryFrom,
} from './release-notes'

// git: a hook sets GIT_DIR and GIT_INDEX_FILE to the repository being committed, and git commands here would act on it.
const repositoryVariables = (await Bun.$`git rev-parse --local-env-vars`.text()).split('\n').filter(Boolean)
for (const name of repositoryVariables) delete process.env[name]

const dirs: string[] = []
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

function git(dir: string, ...args: string[]) {
  return Bun.$`git -c user.name=t -c user.email=t@example.com -c commit.gpgsign=false ${args}`
    .cwd(dir)
    .quiet()
}

async function repoWithCommit(subject: string) {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-release-notes-test-'))
  dirs.push(dir)
  await git(dir, 'init', '-q', '-b', 'main')
  await git(dir, 'commit', '-q', '--allow-empty', '-m', subject)
  return dir
}

async function repoWithMerges(branches: { name: string; subject: string }[]) {
  const dir = await repoWithCommit('Release 0.1.0')
  await git(dir, 'tag', 'v0.1.0')
  for (const branch of branches) {
    await git(dir, 'checkout', '-q', '-b', branch.name)
    await git(dir, 'commit', '-q', '--allow-empty', '-m', `work on ${branch.name}`)
    await git(dir, 'checkout', '-q', 'main')
    await git(dir, 'merge', '-q', '--no-ff', branch.name, '-m', branch.subject)
  }
  return dir
}

describe('merges since the previous release', () => {
  test('lists what each merge changed, oldest first, without its branch commits', async () => {
    const dir = await repoWithMerges([
      { name: 'csv-export', subject: 'Merge csv-export: dashboards export as CSV' },
      { name: 'faster-sync', subject: 'Merge faster-sync: a sync of a large stream commits as it goes' },
    ])

    expect(await previousReleaseTag(dir, '0.1.1')).toBe('v0.1.0')
    expect(await mergedSince(dir, 'v0.1.0')).toEqual([
      'dashboards export as CSV',
      'a sync of a large stream commits as it goes',
    ])
  })

  test('releasing a tagged version again starts from the release before it, not from its own tag', async () => {
    const dir = await repoWithMerges([
      { name: 'csv-export', subject: 'Merge csv-export: dashboards export as CSV' },
    ])
    await git(dir, 'commit', '-q', '--allow-empty', '-m', 'Release 0.1.1')
    await git(dir, 'tag', 'v0.1.1')

    expect(await previousReleaseTag(dir, '0.1.1')).toBe('v0.1.0')
  })

  test('has no previous tag before the first release', async () => {
    const dir = await repoWithCommit('first')

    expect(await previousReleaseTag(dir, '0.1.0')).toBeUndefined()
  })
})

describe("reading the model's result", () => {
  test('counts smaller changes once each, leaving out highlighted and made-up merge numbers', () => {
    const result = {
      structured_output: {
        highlights: [{ label: ' CSV export ', detail: 'Download any dashboard as CSV. ', merges: [1, 2] }],
        smaller: [2, 3, 3, 4, 9, 0],
        changes: [],
      },
    }

    expect(summaryFrom(result, ['1', '2', '3', '4'])).toMatchObject({
      highlights: [{ label: 'CSV export', detail: 'Download any dashboard as CSV.' }],
      smaller: 2,
    })
  })

  test("lists each merge in the model's words, keeping the subject of one it gave no line", () => {
    const subjects = [
      'dashboards export as CSV, with the code review’s nits fixed',
      'the sync engine review written down, code review waived by the user',
      'syncs retry a rate-limited request after the time the API asks for (sync-reliability 11)',
    ]
    const lines = [
      { merge: 3, line: 'retry rate-limited requests when the API asks' },
      { merge: 1, line: ' export dashboards as CSV. ' },
      { merge: 2, line: '' },
      { merge: 9, line: 'a merge that was never made' },
    ]

    expect(
      summaryFrom({ structured_output: { highlights: [], smaller: [], changes: lines } }, subjects).changes,
    ).toEqual([
      'export dashboards as CSV',
      'the sync engine review written down, code review waived by the user',
      'retry rate-limited requests when the API asks',
    ])
  })

  test("keeps every merge's subject when the result has no lines", () => {
    const subjects = ['dashboards export as CSV', 'the sync engine review written down']

    expect(summaryFrom({ structured_output: { highlights: [], smaller: [] } }, subjects).changes).toEqual(
      subjects,
    )
  })

  test('refuses a result without the lists the notes are made from', () => {
    expect(() => summaryFrom({ result: 'sorry' }, ['1', '2', '3'])).toThrow('no highlights and smaller lists')
  })
})

describe('the notes', () => {
  test('list each highlight, then count the smaller changes', () => {
    const notes = formatNotes({
      highlights: [
        { label: 'CSV export', detail: 'Download any dashboard as CSV.' },
        { label: 'Queued syncs', detail: 'Syncs past the limit wait their turn and show as Queued.' },
      ],
      smaller: 3,
    })

    expect(notes).toBe(
      [
        '- **CSV export.** Download any dashboard as CSV.',
        '- **Queued syncs.** Syncs past the limit wait their turn and show as Queued.',
        '',
        'Plus 3 more fixes and improvements.',
      ].join('\n'),
    )
  })

  test('say a release has only smaller changes, or none a user would notice', () => {
    expect(formatNotes({ highlights: [], smaller: 1 })).toBe('1 fix or improvement.')
    expect(formatNotes({ highlights: [], smaller: 0 })).toBe(
      'Behind-the-scenes work only; nothing you would notice changed.',
    )
  })
})

describe('CHANGELOG.md', () => {
  test('the first entry creates it under its header', () => {
    const changelog = addToChangelog(undefined, '0.1.1', '2026-11-09', '- **CSV export.** Download it.')

    expect(changelog).toStartWith('# Changelog\n')
    expect(changelog).toEndWith('\n\n## 0.1.1 · 2026-11-09\n\n- **CSV export.** Download it.\n')
  })

  test('a later entry goes above the earlier ones, below the header', () => {
    const first = addToChangelog(undefined, '0.1.1', '2026-11-09', 'First.')
    const second = addToChangelog(first, '0.1.2', '2026-11-10', 'Second.')

    expect(second.indexOf('## 0.1.2')).toBeLessThan(second.indexOf('## 0.1.1'))
    expect(second.indexOf('# Changelog')).toBe(0)
    expect(second).toContain('## 0.1.2 · 2026-11-10\n\nSecond.\n\n## 0.1.1 · 2026-11-09\n\nFirst.\n')
  })
})

describe('the GitHub release', () => {
  const dmg = {
    name: 'Etlo-0.1.1-arm64.dmg',
    url: 'https://updates.example/mac/Etlo-0.1.1-arm64.dmg',
  }

  const merges = {
    since: 'v0.1.0',
    changes: ['dashboards export as CSV', 'the sync engine review written down'],
  }
  const folded = [
    '<details>',
    '<summary>Every merge since v0.1.0</summary>',
    '',
    '- dashboards export as CSV',
    '- the sync engine review written down',
    '',
    '</details>',
    '',
  ].join('\n')

  test('has the notes, a link to the dmg, then every merge folded away', () => {
    const notes = '- **CSV export.** Download any dashboard as CSV.'

    expect(githubReleaseBody({ notes, merges, downloads: [dmg] })).toBe(
      [
        '- **CSV export.** Download any dashboard as CSV.',
        '',
        '**Download:** [Etlo-0.1.1-arm64.dmg](https://updates.example/mac/Etlo-0.1.1-arm64.dmg)',
        '',
        '<details>',
        '<summary>Every merge since v0.1.0</summary>',
        '',
        '- dashboards export as CSV',
        '- the sync engine review written down',
        '',
        '</details>',
        '',
      ].join('\n'),
    )
  })

  test('released without notes (--no-notes), still lists every merge', () => {
    expect(githubReleaseBody({ merges, downloads: [dmg] })).toBe(
      `**Download:** [Etlo-0.1.1-arm64.dmg](https://updates.example/mac/Etlo-0.1.1-arm64.dmg)\n\n${folded}`,
    )
  })

  test('with nothing merged and no dmg, says it has no notes', () => {
    expect(githubReleaseBody({ merges: { since: 'v0.1.0', changes: [] }, downloads: [] })).toBe(
      'This release has no notes.\n',
    )
    expect(githubReleaseBody({ downloads: [] })).toBe('This release has no notes.\n')
  })
})
