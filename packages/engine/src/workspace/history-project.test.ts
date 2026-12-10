import { afterEach, describe, expect, test } from 'bun:test'
import { UTC, parseTimezone } from '@etlo/calendar'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FS_ON_THE_THREAD_POOL, History } from './history.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  historyOf,
  onCleanup,
  openTestEngine,
  owner,
  workspaceOf,
  writeProjectTimezone,
} from '../testing/harness.ts'

afterEach(cleanup)

test('the initial project is committed by the engine itself', async () => {
  const engine = await demoEngine()
  const [initial] = await engine.historyEntries(owner)
  expect(initial).toMatchObject({ title: 'Initial project', author: 'Engine' })
  expect(existsSync(join(workspaceOf(engine).root, '.git'))).toBe(true)
  const gitignore = await readFile(join(workspaceOf(engine).root, '.gitignore'), 'utf8')
  for (const line of ['warehouse.duckdb*', 'meta.sqlite*']) {
    expect(gitignore).toContain(line)
  }
})

test('a hand-edited .gitignore keeps its rules and gains the missing managed ones', async () => {
  const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  await writeFile(join(root, '.gitignore'), 'scratch/\nsettings.json')
  const engine = await openTestEngine({ root })
  expect(await readFile(join(root, '.gitignore'), 'utf8')).toBe(
    'scratch/\nsettings.json\nwarehouse.duckdb*\nmeta.sqlite*\nuploads/\nconnector-tests/\nconnector-pids\n',
  )
  expect((await engine.historyEntries(owner)).map((e) => e.title)).toEqual(['Initial project'])
})

test('new ignore rules in an existing repo are their own commit', async () => {
  const engine = await demoEngine()
  const root = workspaceOf(engine).root
  await closeTestEngine(engine)
  const path = join(root, '.gitignore')
  await writeFile(path, (await readFile(path, 'utf8')).replace('meta.sqlite*\n', ''))
  const reopened = await openTestEngine({ root })
  expect(await readFile(path, 'utf8')).toContain('meta.sqlite*')
  expect((await reopened.historyEntries(owner)).map((e) => e.title)).toEqual([
    'Updated ignore rules',
    'Initial project',
  ])
})

test('the project file is versioned: a hand edit to it is an entry of its own, and undoing that entry takes it back', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await writeProjectTimezone(root, 'Europe/Berlin')
  const id = await historyOf(engine).commit('Days in Europe/Berlin', { name: 'x', email: 'x@users.invalid' })
  expect(id).toBeDefined()
  const [entry] = await engine.historyEntries(owner)
  expect(entry!.files).toEqual([{ path: 'project.json', kind: 'project', name: null, change: 'modified' }])

  await engine.undo(owner, { id: id! })
  expect(await engine.projectTimezone(owner)).toEqual({ kind: 'named', timezone: UTC })
})

describe("the machine's timezone", () => {
  const berlin = { kind: 'named' as const, timezone: parseTimezone('Europe/Berlin')! }

  test("a new project's file names it, in the initial project", async () => {
    const engine = await openTestEngine({ machineTimezone: () => 'Europe/Berlin' })

    expect(await engine.projectTimezone(owner)).toEqual(berlin)
    expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual(['Initial project'])
  })

  async function projectFromBeforeTimezones() {
    const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
    onCleanup(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'sources'))
    await new History(root, FS_ON_THE_THREAD_POOL).init()
    return root
  }

  test('an existing project gets it on first open, as one entry by the engine; the next open writes nothing', async () => {
    const root = await projectFromBeforeTimezones()

    const first = await openTestEngine({ root, machineTimezone: () => 'Europe/Berlin' })
    expect(await first.projectTimezone(owner)).toEqual(berlin)
    const entries = await first.historyEntries(owner)
    expect(entries.map(({ title, author }) => ({ title, author }))).toEqual([
      { title: 'Days now start at midnight in Europe/Berlin', author: 'Engine' },
      { title: 'Initial project', author: 'Engine' },
    ])
    expect(entries[0]!.files).toEqual([
      { path: 'project.json', kind: 'project', name: null, change: 'added' },
    ])
    await closeTestEngine(first)

    const again = await openTestEngine({ root, machineTimezone: () => 'America/New_York' })
    expect(await again.historyEntries(owner)).toEqual(entries)
    expect(await again.projectTimezone(owner)).toEqual(berlin)
  })

  test('undoing that entry leaves the project on UTC, and the next open does not set it again', async () => {
    const root = await projectFromBeforeTimezones()
    const first = await openTestEngine({ root, machineTimezone: () => 'Europe/Berlin' })
    const [given] = await first.historyEntries(owner)

    await first.undo(owner, { id: given!.id })
    expect(await first.projectTimezone(owner)).toEqual({ kind: 'named', timezone: UTC })
    const undone = await first.historyEntries(owner)
    await closeTestEngine(first)

    const again = await openTestEngine({ root, machineTimezone: () => 'Europe/Berlin' })
    expect(await again.historyEntries(owner)).toEqual(undone)
    expect(await again.projectTimezone(owner)).toEqual({ kind: 'named', timezone: UTC })
  })
})

describe('project context history and undo', () => {
  test('saving context.md records a history entry, hand edits record separately, and undo restores prior state', async () => {
    const engine = await openTestEngine()
    const root = workspaceOf(engine).root
    await engine.saveProjectContext(owner, '')
    expect(await engine.projectContext(owner)).toEqual({ kind: 'missing', markdown: '', bytes: 0 })

    const first = await engine.saveProjectContext(owner, '# Rules\n- Fiscal year starts Feb 1.\n')
    expect(first.commit).toBeTruthy()
    expect(first.result).toEqual({
      kind: 'present',
      markdown: '# Rules\n- Fiscal year starts Feb 1.\n',
      bytes: Buffer.byteLength('# Rules\n- Fiscal year starts Feb 1.\n', 'utf8'),
    })
    const [added] = await engine.historyEntries(owner)
    expect(added!.files).toEqual([{ path: 'context.md', kind: 'project', name: null, change: 'added' }])

    await writeFile(join(root, 'context.md'), '# Rules\n- Hand edited rule.\n')
    const second = await engine.saveProjectContext(owner, '# Rules\n- Second saved rule.\n')
    const entries = await engine.historyEntries(owner)
    expect(entries[0]!.title).toBe('Updated project context')
    expect(entries[1]!.title).toBe('Changes outside the agent')
    expect(entries[1]!.files).toEqual([
      { path: 'context.md', kind: 'project', name: null, change: 'modified' },
    ])

    await engine.undo(owner, { id: second.commit! })
    expect(await engine.projectContext(owner)).toEqual({
      kind: 'present',
      markdown: '# Rules\n- Hand edited rule.\n',
      bytes: Buffer.byteLength('# Rules\n- Hand edited rule.\n', 'utf8'),
    })

    await engine.undo(owner, { id: entries[1]!.id })
    await engine.undo(owner, { id: first.commit! })
    expect(await engine.projectContext(owner)).toEqual({ kind: 'missing', markdown: '', bytes: 0 })
  })
})
