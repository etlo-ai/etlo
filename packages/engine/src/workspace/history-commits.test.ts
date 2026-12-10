import { afterEach, expect, spyOn, test } from 'bun:test'
import git from 'isomorphic-git'
import fs from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { tokenAuthenticator } from '../auth/principal.ts'
import { authorOf, StaleHead } from './history.ts'
import { replaceTextBlock } from '../dashboards/layout.ts'
import { serve } from '../http/server.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  historyOf,
  onCleanup,
  openTestEngine,
  owner,
  principal,
  until,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

test('a hand edit that keeps the size of the file, made right after a commit, goes into the next commit', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  const author = { name: 'x', email: 'x@users.invalid' }
  await mkdir(join(root, 'models'), { recursive: true })
  for (const n of [1, 2, 3, 4, 5]) {
    await writeFile(join(root, 'models', 'same_size.sql'), `select ${n}\n`)
    const commit = await historyOf(engine).commit(`Select ${n}`, author)
    const { blob } = await git.readBlob({ fs, dir: root, oid: commit!, filepath: 'models/same_size.sql' })
    expect(Buffer.from(blob).toString()).toBe(`select ${n}\n`)
  }
})

test('what another git client staged goes into the next commit, so the engine never writes back an index older than the one on disk', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await writeFile(join(root, 'NOTES.md'), 'staged by another client\n')
  await git.add({ fs, dir: root, filepath: 'NOTES.md' })
  await mkdir(join(root, 'models'), { recursive: true })
  await writeFile(join(root, 'models', 'hand.sql'), 'select 1\n')

  const commit = await historyOf(engine).commit('Hand edit', { name: 'x', email: 'x@users.invalid' })
  expect(await git.listFiles({ fs, dir: root, ref: commit! })).toContain('NOTES.md')
  expect(await git.listFiles({ fs, dir: root })).toContain('NOTES.md')
})

test('what another git client staged stays out of the next commit once it deletes the index', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  const author = { name: 'x', email: 'x@users.invalid' }
  await writeFile(join(root, 'NOTES.md'), 'staged by another client\n')
  await git.add({ fs, dir: root, filepath: 'NOTES.md' })
  await historyOf(engine).commit('Nothing in the project changed', author)
  await rm(join(root, '.git', 'index'))
  await mkdir(join(root, 'models'), { recursive: true })
  await writeFile(join(root, 'models', 'hand.sql'), 'select 1\n')

  const commit = await historyOf(engine).commit('Hand edit', author)
  expect(await git.listFiles({ fs, dir: root, ref: commit! })).not.toContain('NOTES.md')
})

test('what another git client stages while a change runs goes into its commit, even when the index was missing before', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  const author = { name: 'x', email: 'x@users.invalid' }
  await rm(join(root, '.git', 'index'))

  const { commit } = await historyOf(engine).commitChange(
    'Add a model',
    author,
    { paths: ['models/hand.sql'] },
    async () => {
      await mkdir(join(root, 'models'), { recursive: true })
      await writeFile(join(root, 'models', 'hand.sql'), 'select 1\n')
      await writeFile(join(root, 'NOTES.md'), 'staged by another client\n')
      await git.add({ fs, dir: root, filepath: 'NOTES.md' })
    },
  )
  const files = await git.listFiles({ fs, dir: root, ref: commit! })
  expect(files).toContain('models/hand.sql')
  expect(files).toContain('NOTES.md')
})

test("a project file the repo's own exclude rules ignore stays out of history when .git points to a git dir elsewhere", async () => {
  const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
  const gitdir = await mkdtemp(join(tmpdir(), 'etlo-test-gitdir-'))
  onCleanup(() => Promise.all([root, gitdir].map((folder) => rm(folder, { recursive: true, force: true }))))
  await git.init({ fs, dir: root, gitdir, defaultBranch: 'main' })
  await writeFile(join(root, '.git'), `gitdir: ${gitdir}\n`)
  await mkdir(join(gitdir, 'info'), { recursive: true })
  await writeFile(join(gitdir, 'info', 'exclude'), 'models/local.sql\n')
  const engine = await openTestEngine({ root })
  await mkdir(join(root, 'models'), { recursive: true })
  await writeFile(join(root, 'models', 'local.sql'), 'select 1\n')
  await writeFile(join(root, 'models', 'shared.sql'), 'select 2\n')

  const commit = await historyOf(engine).commit('Hand edit', { name: 'x', email: 'x@users.invalid' })
  const files = await git.listFiles({ fs, dir: root, gitdir, ref: commit! })
  expect(files).toContain('models/shared.sql')
  expect(files).not.toContain('models/local.sql')
})

test('each commit carries the principal who made it as its git author, under an address built from its id, so a rename keeps it attributable and no real email is committed', async () => {
  const engine = await demoEngine()
  const ada = principal('member')
  ada.subject = { id: 'ada', name: 'Ada Lovelace' }
  const bob = principal('admin')
  bob.subject = { id: 'bob@example.com', name: 'Bob <Builder>' }

  await engine.beginAgentTurn(ada, 'turn-ada')
  await engine.saveModel(ada, 'by_ada', 'select 1 as x', { changes: engine.turnChanges })
  await engine.endAgentTurn(ada, 'turn-ada', "Ada's model")
  await engine.deleteModel(bob, 'by_ada')
  await engine.deleteDashboard(owner, 'sales')

  const entries = await engine.historyEntries(owner)
  expect(entries.slice(0, 3).map((entry) => [entry.title, entry.author])).toEqual([
    ['Removed dashboard Sales pipeline', owner.subject.name],
    ['Removed model by_ada', 'Bob  Builder'],
    ["Agent: Ada's model", 'Ada Lovelace'],
  ])

  const commits = await git.log({ fs, dir: workspaceOf(engine).root, depth: 3 })
  expect(commits.map(({ commit }) => commit.author.email)).toEqual([
    `${owner.subject.id}@users.invalid`,
    'bob%40example.com@users.invalid',
    'ada@users.invalid',
  ])
})

test('an author line can carry neither brackets nor control characters, and ids never collide', () => {
  expect(authorOf({ id: 'ada', name: 'Ada\u0000 <Lovelace>\n' })).toEqual({
    name: 'Ada   Lovelace',
    email: 'ada@users.invalid',
  })
  expect(authorOf({ id: 'x', name: '\u001b[31m' }).name).toBe('[31m')
  expect(authorOf({ id: 'x', name: '<>' }).name).toBe('Unknown')
  expect(authorOf({ id: 'a/b', name: 'A' }).email).not.toBe(authorOf({ id: 'a_b', name: 'A' }).email)
  expect(authorOf({ id: 'a/b', name: 'A' }).email).toBe('a%2Fb@users.invalid')
})

test('a save made during an agent turn commits only its own file; the turn keeps the rest', async () => {
  const engine = await demoEngine()
  const ada = principal('member')
  ada.subject = { id: 'ada', name: 'Ada' }
  const bob = principal('member')
  bob.subject = { id: 'bob', name: 'Bob' }

  await engine.beginAgentTurn(ada, 'turn-ada')
  await engine.saveModel(ada, 'half_done', 'select 1 as x', { changes: engine.turnChanges })
  const head = await historyOf(engine).head()
  const saved = await engine.editTextBlock(bob, 'sales', 'intro', { markdown: 'By Bob' }, { ifMatch: head! })
  expect(await historyOf(engine).changedPaths(saved.commit!)).toEqual(['dashboards/sales.json'])
  const [bobs] = await engine.historyEntries(owner)
  expect(bobs).toMatchObject({ title: 'Edited text: Sales pipeline', author: 'Bob' })

  await engine.undo(bob, { id: saved.commit! })
  const [undo] = await engine.historyEntries(owner)
  expect(await historyOf(engine).changedPaths(undo!.id)).toEqual(['dashboards/sales.json'])

  await engine.endAgentTurn(ada, 'turn-ada', 'Add a model')
  const [turn] = await engine.historyEntries(owner)
  expect(turn).toMatchObject({ title: 'Agent: Add a model', author: 'Ada', turnId: 'turn-ada' })
  expect(await historyOf(engine).changedPaths(turn!.id)).toEqual(['models/half_done.sql'])
})

test('of two saves against the same head, the second is refused instead of overwriting the first', async () => {
  const engine = await demoEngine()
  const head = (await historyOf(engine).head())!
  const outcomes = await Promise.allSettled([
    engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'One' }, { ifMatch: head }),
    engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Two' }, { ifMatch: head }),
  ])
  expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['fulfilled', 'rejected'])
  const refused = outcomes.find((outcome) => outcome.status === 'rejected')!
  expect(refused.reason).toBeInstanceOf(StaleHead)
  const landed = outcomes.find((outcome) => outcome.status === 'fulfilled')!
  const sales = (await workspaceOf(engine).dashboards()).find((d) => d.id === 'sales')!
  expect(sales.blocks).toEqual(landed.value.result.blocks)
  expect(await historyOf(engine).head()).toBe(landed.value.commit)
  expect((await engine.historyEntries(owner)).map((e) => e.title)).toEqual([
    'Edited text: Sales pipeline',
    'Initial project',
  ])
})

test('hand saves in a row each pass with the head the view or the last save answered', async () => {
  const engine = await demoEngine()
  const view = await engine.dashboard(owner, 'sales')
  expect(view.head).toBe(await historyOf(engine).head())

  const first = await engine.editTextBlock(
    owner,
    'sales',
    'intro',
    { markdown: 'One' },
    { ifMatch: view.head! },
  )
  const second = await engine.editTextBlock(
    owner,
    'sales',
    'intro',
    { markdown: 'Two' },
    { ifMatch: first.head! },
  )
  const third = await engine.editTextBlock(
    owner,
    'sales',
    'intro',
    { markdown: 'Three' },
    { ifMatch: second.head! },
  )
  expect(third.head).toBe(third.commit)
  expect(third.head).toBe(await historyOf(engine).head())
  expect((await engine.historyEntries(owner)).map((e) => e.title)).toEqual([
    'Edited text: Sales pipeline',
    'Edited text: Sales pipeline',
    'Edited text: Sales pipeline',
    'Initial project',
  ])

  const stale = engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Four' }, { ifMatch: view.head! })
  await expect(stale).rejects.toBeInstanceOf(StaleHead)
})

test('a save that changes nothing still answers the head its outside edits moved', async () => {
  const engine = await demoEngine()
  const saved = await engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Saved' })
  const file = join(workspaceOf(engine).root, 'dashboards', 'sales.json')
  const original = await readFile(file, 'utf8')
  await writeFile(file, original.replace('Sales pipeline', 'Sales (by hand)'))

  const unchanged = await engine.editTextBlock(
    owner,
    'sales',
    'intro',
    { markdown: 'Saved' },
    { ifMatch: saved.head! },
  )
  expect(unchanged.commit).toBeNull()
  expect(unchanged.head).not.toBe(saved.head)
  expect(unchanged.head).toBe(await historyOf(engine).head())
  const [outside] = await engine.historyEntries(owner)
  expect(outside?.title).toBe('Changes outside the agent')

  const next = await engine.editTextBlock(
    owner,
    'sales',
    'intro',
    { markdown: 'Next' },
    { ifMatch: unchanged.head! },
  )
  expect(next.commit).toBe(await historyOf(engine).head())
})

test('closing the engine lets a commit in flight finish and refuses the next one', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await mkdir(join(root, 'models'), { recursive: true })
  await writeFile(join(root, 'models', 'hand.sql'), 'select 1 as one')
  let committed = false
  const beginning = engine.beginAgentTurn(owner, 'turn-1').then(() => {
    committed = true
  })
  await closeTestEngine(engine)
  expect(committed).toBe(true)
  await beginning
  const [head] = await git.log({ fs, dir: root, depth: 1 })
  expect(head?.commit.message.trim()).toBe('Changes outside the agent')

  const refused = historyOf(engine).commit('Too late', authorOf(owner.subject))
  await expect(refused).rejects.toThrow('It is still on disk')
  let ran = false
  const change = async () => {
    ran = true
  }
  const refusedChange = historyOf(engine).commitChange('Too late', authorOf(owner.subject), {}, change)
  await expect(refusedChange).rejects.toThrow('nothing was saved')
  expect(ran).toBe(false)
})

test('a save applies to the file as the commit queue finds it, not as it was when the request came in', async () => {
  const engine = await demoEngine()
  const paths = ['dashboards/sales.json']
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const other = async () => {
    await gate
    const sales = (await workspaceOf(engine).dashboards()).find((d) => d.id === 'sales')!
    const blocks = replaceTextBlock('revenue_heading', 'From the other window', sales.blocks)
    await workspaceOf(engine).saveDashboard({ ...sales, blocks })
  }
  const first = historyOf(engine).commitChange('Other edit', authorOf(owner.subject), { paths }, other)
  const queued = spyOn(historyOf(engine), 'commitChange')
  const mine = engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Mine' })
  try {
    await until(
      () => queued.mock.calls.length,
      (calls) => calls === 1,
    )
  } finally {
    release()
  }
  await first
  const saved = await mine

  const blocks = saved.result.blocks
  expect(blocks.find((block) => block.id === 'revenue_heading')).toMatchObject({
    markdown: 'From the other window',
  })
  expect(blocks.find((block) => block.id === 'intro')).toMatchObject({ markdown: 'Mine' })
})

test('two commits started at once each hold only their own file, since the queue runs one stage and commit at a time', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await mkdir(join(root, 'models'), { recursive: true })
  await writeFile(join(root, 'models', 'a.sql'), 'select 1 as a')
  await writeFile(join(root, 'models', 'b.sql'), 'select 1 as b')
  const author = authorOf(owner.subject)
  const history = historyOf(engine)
  const [a, b] = await Promise.all([
    history.commit('Add a', author, { paths: ['models/a.sql'] }),
    history.commit('Add b', author, { paths: ['models/b.sql'] }),
  ])
  expect(await history.changedPaths(a!)).toEqual(['models/a.sql'])
  expect(await history.changedPaths(b!)).toEqual(['models/b.sql'])
  expect((await engine.historyEntries(owner)).map((entry) => entry.title)).toEqual([
    'Add b',
    'Add a',
    'Initial project',
  ])
})

test('a head that cannot be read is an error, never a missing head that would skip If-Match', async () => {
  const engine = await demoEngine()
  const root = workspaceOf(engine).root
  const oid = await git.resolveRef({ fs, dir: root, ref: 'HEAD' })
  const object = join(root, '.git', 'objects', oid.slice(0, 2), oid.slice(2))
  await chmod(object, 0o644)
  await writeFile(object, 'not a zlib stream')

  await expect(historyOf(engine).head()).rejects.toThrow()
  await expect(engine.dashboard(owner, 'sales')).rejects.toThrow()
})

test('over HTTP, two text saves in a row pass and a save from an older view is a 409', async () => {
  const engine = await demoEngine()
  const server = serve(
    { engines: new Map([['local', engine]]), defaultId: 'local' },
    { port: 0, authenticator: tokenAuthenticator('t', owner.subject) },
  )
  try {
    const call = (path: string, init: RequestInit = {}, head?: string) => {
      const headers: Record<string, string> = {
        authorization: 'Bearer t',
        'content-type': 'application/json',
      }
      if (head !== undefined) headers['if-match'] = head
      return fetch(`http://127.0.0.1:${server.port}${path}`, { ...init, headers })
    }
    const saveText = (markdown: string, head: string) =>
      call('/api/dashboards/sales/blocks/intro', { method: 'PUT', body: JSON.stringify({ markdown }) }, head)

    const loaded = await call('/api/dashboards/sales')
    const view = (await loaded.json()) as { head: string }
    const first = await saveText('One', view.head)
    expect(first.status).toBe(200)
    const { head } = (await first.json()) as { head: string }
    const second = await saveText('Two', head)
    expect(second.status).toBe(200)

    const stale = await saveText('Elsewhere', view.head)
    expect(stale.status).toBe(409)
  } finally {
    await server.stop(true)
  }
})
