import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { parseTimezone } from '@etlo/calendar'
import git from 'isomorphic-git'
import fs, { existsSync } from 'node:fs'
import { chmod, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from './agent/agent.ts'
import { type Engine, HeldByAgentTurn } from './engine.ts'
import type { ChangeOptions, ChangeResult } from './workspace/project-change.ts'
import {
  cleanup,
  historyOf,
  inProcess,
  onCleanup,
  onceForAllTests,
  openTestEngine,
  owner,
  principal,
  recordingLogger,
  serveTestEngine,
  workspaceOf,
} from './testing/harness.ts'
import { oneRowConnector } from './testing/sync-reset.ts'

afterEach(cleanup)

const named = (name: string) => ({ kind: 'named' as const, timezone: parseTimezone(name)! })

const notesSpec = {
  id: 'notes',
  name: 'Notes',
  description: 'Notes',
  hosts: ['api.notes.example'],
  baseUrl: 'https://api.notes.example',
  config: [{ key: 'team', label: 'Team', type: 'string' }],
  auth: { type: 'none' },
  streams: [
    {
      name: 'notes',
      path: '/notes',
      records: 'notes',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    },
  ],
}

interface ChangeKind {
  name: string
  files: string[]
  setup?: (engine: Engine) => Promise<unknown>
  teardown?: (engine: Engine) => Promise<unknown>
  make: (engine: Engine, options: ChangeOptions) => Promise<ChangeResult<unknown>>
}

const kinds: ChangeKind[] = [
  {
    name: 'create a source',
    files: ['sources/extra.json'],
    make: (engine, options) =>
      engine.createSource(owner, { name: 'Extra', connector: 'demo', config: {} }, options),
  },
  {
    name: 'delete a source',
    files: ['sources/extra.json'],
    setup: (engine) => engine.createSource(owner, { name: 'Extra', connector: 'demo', config: {} }),
    teardown: (engine) => engine.deleteSource(owner, 'extra'),
    make: (engine, options) => engine.deleteSource(owner, 'extra', options),
  },
  {
    name: 'save a model',
    files: ['models/extra.sql'],
    make: (engine, options) => engine.saveModel(owner, 'extra', 'select 1 as x', options),
  },
  {
    name: 'delete a model',
    files: ['models/extra.sql'],
    setup: (engine) => engine.saveModel(owner, 'extra', 'select 1 as x'),
    teardown: (engine) => engine.deleteModel(owner, 'extra'),
    make: (engine, options) => engine.deleteModel(owner, 'extra', options),
  },
  {
    name: 'save a dashboard',
    files: ['dashboards/notes.json'],
    make: (engine, options) =>
      engine.saveDashboard(
        owner,
        { id: 'notes', title: 'Notes', blocks: [{ id: 'intro', type: 'text', markdown: 'Hello' }] },
        options,
      ),
  },
  {
    name: 'delete a dashboard',
    files: ['dashboards/sales.json'],
    make: (engine, options) => engine.deleteDashboard(owner, 'sales', options),
  },
  {
    name: 'rename a dashboard',
    files: ['dashboards/sales.json'],
    make: (engine, options) => engine.renameDashboard(owner, 'sales', 'Renamed', options),
  },
  {
    name: 'edit a text block',
    files: ['dashboards/sales.json'],
    make: (engine, options) =>
      engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Changed' }, options),
  },
  {
    name: 'save a connector',
    files: ['connectors/notes/connector.json'],
    make: (engine, options) => engine.saveConnector(owner, notesSpec, options),
  },
  {
    name: 'delete a connector',
    files: ['connectors/notes/connector.json'],
    setup: (engine) => engine.saveConnector(owner, notesSpec),
    teardown: (engine) => engine.deleteConnector(owner, 'notes'),
    make: (engine, options) => engine.deleteConnector(owner, 'notes', options),
  },
  {
    name: 'set the project timezone',
    files: ['project.json'],
    make: (engine, options) => engine.setProjectTimezone(owner, 'Europe/Berlin', options),
  },
]

function countProjectChanged(engine: Engine) {
  let count = 0
  const stop = engine.on((event) => {
    if (event.type === 'project-changed') count++
  })
  onCleanup(stop)
  return () => count
}

function snapshot(engine: Engine, files: string[]) {
  return Promise.all(
    files.map((file) => readFile(join(workspaceOf(engine).root, file), 'utf8').catch(() => null)),
  )
}

const sharedDirectEngine = onceForAllTests(() => openTestEngine({ blank: false }))
const sharedTurnEngine = onceForAllTests(() => openTestEngine({ blank: false }))

describe('project changes', () => {
  for (const kind of kinds) {
    describe(kind.name, () => {
      test('made directly, is its own history entry, which undoes it', async () => {
        const engine = await sharedDirectEngine()
        await kind.setup?.(engine)
        const before = await snapshot(engine, kind.files)

        const projectChanged = countProjectChanged(engine)
        const changed = await kind.make(engine, {})
        expect(projectChanged()).toBe(1)
        const [entry] = await engine.historyEntries(owner)
        expect(changed.commit).toBe(entry!.id)
        expect(changed.head).toBe(entry!.id)
        expect(entry!.turnId).toBeNull()
        const paths = await historyOf(engine).changedPaths(entry!.id)
        expect(paths.sort()).toEqual(kind.files)

        await engine.undo(owner, { id: entry!.id })
        expect(await snapshot(engine, kind.files)).toEqual(before)
        await kind.teardown?.(engine)
      })

      test("made in a turn, lands in the turn's one entry and is undone with the turn", async () => {
        const engine = await sharedTurnEngine()
        await kind.setup?.(engine)
        const before = await snapshot(engine, kind.files)
        const entries = await engine.historyEntries(owner)
        const turnId = `turn-${kind.name.replace(/\s+/g, '-')}`

        await engine.beginAgentTurn(owner, turnId)
        const projectChanged = countProjectChanged(engine)
        const changed = await kind.make(engine, { changes: engine.turnChanges })
        expect(projectChanged()).toBe(1)
        expect(changed).toMatchObject({ commit: null, head: null })
        expect(await engine.historyEntries(owner)).toEqual(entries)
        await engine.endAgentTurn(owner, turnId, kind.name)

        const [turn] = await engine.historyEntries(owner)
        expect(turn).toMatchObject({ title: `Agent: ${kind.name}`, turnId })
        const paths = await historyOf(engine).changedPaths(turn!.id)
        expect(paths.sort()).toEqual(kind.files)
        await engine.undo(owner, { turnId })
        expect(await snapshot(engine, kind.files)).toEqual(before)
        await kind.teardown?.(engine)
      })
    })
  }

  test('a timezone set, and its undo, whose rebuild fails after the commit are answered as done, each failure logged once', async () => {
    const { log, lines } = recordingLogger()
    const engine = await openTestEngine({ log, projectTimezone: 'Asia/Tokyo' })
    const deals = join(workspaceOf(engine).root, 'models', 'deals.sql')
    await chmod(deals, 0o000)
    onCleanup(() => chmod(deals, 0o644))

    const set = await engine.setProjectTimezone(owner, 'America/New_York')
    const undone = await engine.undo(owner, { id: set.commit! })

    expect(set.result).toEqual(named('America/New_York'))
    expect(undone.undone).toBe(set.commit!)
    expect(lines.filter((line) => line.level === 'error').map((line) => line.message)).toEqual([
      expect.stringContaining('Set the project timezone to America/New_York, but rebuilding'),
      expect.stringContaining(`Undid ${set.commit}, but rebuilding`),
    ])
  })

  test('a direct change or an undo touching a file the open turn changed is refused until the turn ends', async () => {
    const engine = await openTestEngine({ blank: false })
    const server = serveTestEngine(engine)
    const ada = principal('member')
    ada.subject = { id: 'ada', name: 'Ada' }
    const renamed = await engine.renameDashboard(owner, 'sales', 'Sales, renamed')

    await engine.beginAgentTurn(ada, 'turn-1')
    const inTurn = { changes: engine.turnChanges }
    await engine.editTextBlock(ada, 'sales', 'intro', { markdown: 'Half done' }, inTurn)
    const held =
      'The agent is changing dashboards/sales.json in its current turn; try again once it finishes.'
    const save = engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Mine' })
    await expect(save).rejects.toBeInstanceOf(HeldByAgentTurn)
    await expect(engine.undo(owner, { id: renamed.commit! })).rejects.toBeInstanceOf(HeldByAgentTurn)
    const response = await fetch(`http://127.0.0.1:${server.port}/api/dashboards/sales/blocks/intro`, {
      method: 'PUT',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({ markdown: 'Over HTTP' }),
    })
    expect(response.status).toBe(423)
    expect(await response.json()).toEqual({ error: held })
    await engine.saveModel(owner, 'extra', 'select 1 as x')
    await engine.endAgentTurn(ada, 'turn-1', 'Edit the intro')

    const [turn] = await engine.historyEntries(owner)
    expect(await historyOf(engine).changedPaths(turn!.id)).toEqual(['dashboards/sales.json'])
    const after = await engine.editTextBlock(owner, 'sales', 'intro', { markdown: 'Mine' })
    expect(after.commit).not.toBeNull()
  })

  test("the turn's own user is refused too: a commit of theirs would take the agent's edit out of the turn", async () => {
    const engine = await openTestEngine({ blank: false })
    const ada = principal('member')
    ada.subject = { id: 'ada', name: 'Ada' }
    await engine.beginAgentTurn(ada, 'turn-1')
    const inTurn = { changes: engine.turnChanges }
    await engine.editTextBlock(ada, 'sales', 'intro', { markdown: 'Half done' }, inTurn)

    const own = engine.renameDashboard(ada, 'sales', 'Ada by hand')
    await expect(own).rejects.toThrow(
      'The agent is changing dashboards/sales.json in its current turn; try again once it finishes.',
    )
    await engine.endAgentTurn(ada, 'turn-1', 'Edit the intro')

    const [turn] = await engine.historyEntries(owner)
    expect(await historyOf(engine).changedPaths(turn!.id)).toEqual(['dashboards/sales.json'])
    expect(turn).toMatchObject({ turnId: 'turn-1' })
  })

  test('add_source in a turn is undone with the turn', async () => {
    const engine = await openTestEngine({ ...inProcess([oneRowConnector('fast')]), blank: false })
    const agent = buildAgent(engine, new MockLanguageModelV4(), { principal: owner, timezone: UTC })
    const options = {
      toolCallId: 'call',
      messages: [],
      abortSignal: new AbortController().signal,
      context: {},
    }

    await engine.beginAgentTurn(owner, 'turn-1')
    const added = agent.tools.add_source.execute!({ connector: 'fast', name: 'Extra' }, options)
    await Array.fromAsync(added as AsyncIterable<unknown>)
    await engine.endAgentTurn(owner, 'turn-1', 'Add a source')
    const titles = (await engine.historyEntries(owner)).map((entry) => entry.title)
    expect(titles).toEqual(['Agent: Add a source', 'Initial project'])

    await engine.undo(owner, { turnId: 'turn-1' })
    const sources = await workspaceOf(engine).sources()
    expect(sources.map((source) => source.id)).toEqual(['demo'])
  })

  test("a connector's test settings stay out of history and go with the connector", async () => {
    const engine = await openTestEngine()
    await engine.saveConnector(owner, notesSpec)
    const entries = await engine.historyEntries(owner)

    await engine.saveConnectorTestSettings(owner, 'notes', { config: { team: 'support' } })
    const file = join(workspaceOf(engine).root, 'connector-tests', 'notes.json')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ team: 'support' })
    expect(await engine.historyEntries(owner)).toEqual(entries)
    const status = await git.statusMatrix({ fs, dir: workspaceOf(engine).root })
    expect(status.filter(([, head, workdir]) => head !== 1 || workdir !== 1)).toEqual([])

    await engine.deleteConnector(owner, 'notes')
    expect(existsSync(file)).toBe(false)
  })
})
