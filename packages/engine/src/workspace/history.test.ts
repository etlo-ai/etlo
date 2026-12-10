import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Engine } from '../engine.ts'
import { tokenAuthenticator } from '../auth/principal.ts'
import { authorOf, FS_ON_THE_THREAD_POOL, type HistoryFs } from './history.ts'
import { FS_IN_THIS_THREAD } from '../testing/fs-in-this-thread.ts'
import { serve } from '../http/server.ts'
import {
  cleanup,
  closeTestEngine,
  demoEngine,
  historyOf,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const ownersDashboard = {
  id: 'owners',
  title: 'Owners',
  blocks: [
    {
      id: 'won',
      title: 'Won',
      type: 'bar' as const,
      x: 'owner',
      y: 'won',
      sql: 'select owner, won from models.won_by_owner',
    },
  ],
}

async function agentTurn(engine: Engine, turnId: string) {
  const inTurn = { changes: engine.turnChanges }
  await engine.beginAgentTurn(owner, turnId)
  const sql = 'select owner, sum(amount) as won from models.deals where is_won group by 1'
  await engine.saveModel(owner, 'won_by_owner', sql, inTurn)
  await engine.saveDashboard(owner, ownersDashboard, inTurn)
  const sales = (await workspaceOf(engine).dashboards()).find((d) => d.id === 'sales')!
  await engine.saveDashboard(owner, { ...sales, title: 'Sales (edited)' }, inTurn)
  await engine.endAgentTurn(owner, turnId, 'Add an owners dashboard')
}

test('an agent turn is one commit and can be undone as a unit', async () => {
  const engine = await demoEngine()
  await agentTurn(engine, 'turn-1')
  const [latest] = await engine.historyEntries(owner)
  expect(latest).toMatchObject({
    title: 'Agent: Add an owners dashboard',
    author: owner.subject.name,
    turnId: 'turn-1',
    undoneBy: null,
  })

  const result = await engine.undo(owner, { turnId: 'turn-1' })
  expect(result.files.sort()).toEqual([
    'dashboards/owners.json',
    'dashboards/sales.json',
    'models/won_by_owner.sql',
  ])

  expect((await workspaceOf(engine).dashboards()).map((d) => d.id)).toEqual(['sales'])
  expect((await workspaceOf(engine).dashboards())[0]!.title).toBe('Sales pipeline')
  expect((await engine.catalog(owner)).some((t) => t.table === 'models.won_by_owner')).toBe(false)

  const [undo, turn] = await engine.historyEntries(owner)
  expect(undo).toMatchObject({
    title: 'Undo: Agent: Add an owners dashboard',
    author: owner.subject.name,
    undoes: turn!.id,
  })
  expect(turn!.undoneBy).toBe(undo!.id)
  await expect(engine.undo(owner, { turnId: 'turn-1' })).rejects.toThrow('already undone')

  await engine.undo(owner, { id: undo!.id })
  expect((await workspaceOf(engine).dashboards()).map((d) => d.id).sort()).toEqual(['owners', 'sales'])
  expect((await engine.catalog(owner)).some((t) => t.table === 'models.won_by_owner')).toBe(true)
  const [redo, afterUndo] = await engine.historyEntries(owner)
  expect(redo!.undoes).toBe(undo!.id)
  expect(afterUndo!.undoneBy).toBe(redo!.id)
})

test("on the app's fs, which hands each git file call to the thread pool, an engine keeps the same history as on the tests' fs, across a reopen", async () => {
  async function turnUndoneAndReopened(historyFs: HistoryFs) {
    const engine = await demoEngine({ historyFs })
    await agentTurn(engine, 'turn-1')
    await engine.undo(owner, { turnId: 'turn-1' })
    const root = workspaceOf(engine).root
    await closeTestEngine(engine)
    const reopened = await openTestEngine({ root, historyFs })
    await agentTurn(reopened, 'turn-2')
    const entries = await reopened.historyEntries(owner)
    return entries.map(({ title, author, turnId, files }) => ({ title, author, turnId, files }))
  }

  const onTheApps = await turnUndoneAndReopened(FS_ON_THE_THREAD_POOL)
  expect(onTheApps.map((entry) => entry.title)).toEqual([
    'Agent: Add an owners dashboard',
    'Undo: Agent: Add an owners dashboard',
    'Agent: Add an owners dashboard',
    'Initial project',
  ])
  expect(onTheApps).toEqual(await turnUndoneAndReopened(FS_IN_THIS_THREAD))
})

test('each entry lists the project files it changed, by kind and id', async () => {
  const engine = await demoEngine()
  await agentTurn(engine, 'turn-1')
  await engine.undo(owner, { turnId: 'turn-1' })
  const [undo, turn] = await engine.historyEntries(owner)
  expect(turn).toBeDefined()
  expect(undo).toBeDefined()
  expect(turn!.files.sort((a, b) => a.path.localeCompare(b.path))).toEqual([
    { path: 'dashboards/owners.json', kind: 'dashboard', name: 'owners', change: 'added' },
    { path: 'dashboards/sales.json', kind: 'dashboard', name: 'sales', change: 'modified' },
    { path: 'models/won_by_owner.sql', kind: 'model', name: 'won_by_owner', change: 'added' },
  ])
  expect(undo!.files.find((file) => file.name === 'owners')).toMatchObject({ change: 'deleted' })

  const initial = (await engine.historyEntries(owner)).at(-1)
  expect(initial).toBeDefined()
  expect(initial!.files.every((file) => file.change === 'added')).toBe(true)
  expect(initial!.files.map((file) => file.kind)).toContain('project')
})

test('a diff gives each changed file its text before and after the change', async () => {
  const engine = await demoEngine()
  await agentTurn(engine, 'turn-1')
  const [turn] = await engine.historyEntries(owner)
  expect(turn).toBeDefined()
  const files = await engine.historyDiff(owner, turn!.id)

  const model = files.find((file) => file.path === 'models/won_by_owner.sql')
  expect(model).toMatchObject({ change: 'added', before: null, omitted: null })
  expect(model!.after).toContain('sum(amount) as won')
  const sales = files.find((file) => file.path === 'dashboards/sales.json')
  expect(sales).toBeDefined()
  expect(sales!.before).toContain('"Sales pipeline"')
  expect(sales!.after).toContain('"Sales (edited)"')
})

test('a diff leaves out the text of a binary or oversized file and refuses an unknown id', async () => {
  const engine = await demoEngine()
  const root = workspaceOf(engine).root
  await mkdir(join(root, 'connectors', 'blobs'), { recursive: true })
  await writeFile(join(root, 'connectors', 'blobs', 'icon.png'), Buffer.from([0x89, 0x50, 0x00, 0x01]))
  await writeFile(join(root, 'connectors', 'blobs', 'big.json'), 'x'.repeat(600 * 1024))
  const id = await historyOf(engine).commit('Add blobs', { name: 'x', email: 'x@users.invalid' })
  expect(id).toBeDefined()
  const files = await engine.historyDiff(owner, id!)
  expect(files.map(({ path, omitted, before, after }) => ({ path, omitted, before, after }))).toEqual([
    { path: 'connectors/blobs/big.json', omitted: 'too-large', before: null, after: null },
    { path: 'connectors/blobs/icon.png', omitted: 'binary', before: null, after: null },
  ])

  await expect(engine.historyDiff(owner, 'a'.repeat(40))).rejects.toThrow('Unknown change')
  await expect(engine.historyDiff(owner, '../../config')).rejects.toThrow('Unknown change')
})

test('undo refuses to overwrite later changes', async () => {
  const engine = await demoEngine()
  await agentTurn(engine, 'turn-1')
  const path = join(workspaceOf(engine).root, 'dashboards', 'sales.json')
  const edited = (await readFile(path, 'utf8')).replace('Sales (edited)', 'Sales (by hand)')
  await writeFile(path, edited)

  await expect(engine.undo(owner, { turnId: 'turn-1' })).rejects.toThrow(
    "Can't undo: dashboards/sales.json changed since",
  )
  expect(await readFile(path, 'utf8')).toBe(edited)
  expect(existsSync(join(workspaceOf(engine).root, 'dashboards', 'owners.json'))).toBe(true)
})

test('hand edits made before a turn are committed separately and survive its undo', async () => {
  const engine = await demoEngine()
  const modelPath = join(workspaceOf(engine).root, 'models', 'monthly_revenue.sql')
  const handEdit = `${await readFile(modelPath, 'utf8')}-- reviewed\n`
  await writeFile(modelPath, handEdit)

  await agentTurn(engine, 'turn-1')
  const titles = (await engine.historyEntries(owner)).map((e) => e.title)
  expect(titles.slice(0, 3)).toEqual([
    'Agent: Add an owners dashboard',
    'Changes outside the agent',
    'Initial project',
  ])

  await engine.undo(owner, { turnId: 'turn-1' })
  expect(await readFile(modelPath, 'utf8')).toBe(handEdit)
})

test('a turn that changes nothing makes no commit', async () => {
  const engine = await demoEngine()
  await engine.beginAgentTurn(owner, 'turn-1')
  await engine.endAgentTurn(owner, 'turn-1', 'Just a question')
  expect((await engine.historyEntries(owner)).map((e) => e.title)).toEqual(['Initial project'])
  await expect(engine.undo(owner, { turnId: 'turn-1' })).rejects.toThrow('made no changes')
})

test('history and undo work over the HTTP API', async () => {
  const engine = await demoEngine()
  await agentTurn(engine, 'turn-1')
  const server = serve(
    { engines: new Map([['local', engine]]), defaultId: 'local' },
    { port: 0, authenticator: tokenAuthenticator('t', owner.subject) },
  )
  try {
    const call = (path: string, init: RequestInit = {}) =>
      fetch(`http://127.0.0.1:${server.port}${path}`, {
        ...init,
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      })

    const history = (await (await call('/api/history')).json()) as { turnId: string | null }[]
    expect(history[0]!.turnId).toBe('turn-1')

    const undo = await call('/api/undo', { method: 'POST', body: JSON.stringify({ turnId: 'turn-1' }) })
    expect(undo.status).toBe(200)
    expect((await workspaceOf(engine).dashboards()).map((d) => d.id)).toEqual(['sales'])

    const again = await call('/api/undo', { method: 'POST', body: JSON.stringify({ turnId: 'turn-1' }) })
    expect(again.status).toBe(400)
    expect(await again.json()).toEqual({ error: 'That change was already undone' })
  } finally {
    await server.stop(true)
  }
})

test('a change that commits from inside the commit queue is refused instead of waiting on itself, and work it leaves running may commit once it ends', async () => {
  const engine = await openTestEngine()
  const root = workspaceOf(engine).root
  await mkdir(join(root, 'models'), { recursive: true })
  const author = authorOf(owner.subject)
  const history = historyOf(engine)
  const paths = ['models/inner.sql']

  const nested = history.commitChange('Outer', author, { paths }, async () => {
    await writeFile(join(root, 'models', 'inner.sql'), 'select 1 as x')
    await history.commit('Inner', author, { paths })
  })
  await expect(nested).rejects.toThrow('would wait on itself forever')
  await expect(history.inQueue(() => history.commit('Inner', author))).rejects.toThrow(
    'would wait on itself forever',
  )

  const gate = Promise.withResolvers<void>()
  let afterwards!: Promise<string | null>
  await history.inQueue(async () => {
    afterwards = gate.promise.then(() => history.commit('Afterwards', author, { paths }))
  })
  gate.resolve()
  expect(await afterwards).toBe(await history.head())
  expect(await history.changedPaths((await history.head())!)).toEqual(['models/inner.sql'])
})
