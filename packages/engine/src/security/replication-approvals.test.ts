import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import type { z } from 'zod'
import {
  CONNECT_KEY,
  defineConnector,
  type LeftInSource,
  type ReplicationApproval,
  type ReplicationNames,
} from '@etlo/connector-sdk'
import { builtInConnectors } from '@etlo/connectors'
import { buildAgent } from '../agent/agent.ts'
import { SyncLine } from '../sync/sync-line.ts'
import { type SecretStore } from '../workspace/secrets.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import {
  anyoneAs,
  cleanup,
  hangUntilStopped,
  inProcess,
  member,
  openTestEngine,
  owner,
  serveTestEngine,
  until,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const PASSWORD = 'hunter2-replica'

const names: ReplicationNames = { slot: 'etlo_probe', publication: 'etlo_probe' }

const handed: ReplicationApproval[] = []

const cleaning = {
  asked: [] as ReplicationNames[],
  left: [] as LeftInSource[],
  unreachable: false,
  answers: true,
}

type Gate = ReturnType<typeof Promise.withResolvers<void>>

const inTheDatabase = {
  slots: new Set<string>(),
  beforeMakingTheSlot: null as { waiting: Gate; go: Gate } | null,
}

afterEach(() => {
  handed.length = 0
  Object.assign(cleaning, { asked: [], left: [], unreachable: false, answers: true })
  Object.assign(inTheDatabase, { slots: new Set(), beforeMakingTheSlot: null })
})

const slotIn = (database: unknown, slot: string) => `${String(database ?? 'first')}/${slot}`

const replicating = defineConnector({
  id: 'replicating',
  name: 'Replicating',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [
    { key: 'changes', label: 'How changes are read', type: 'string' },
    { key: 'database', label: 'Database', type: 'string' },
    { key: 'password', label: 'Password', type: 'secret' },
  ],
  discover: async () => [
    { name: 'items', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'incremental' },
  ],
  async *read() {},
  sourceRead: {
    chosenBy: { key: 'changes', value: 'replication' },
    databaseBy: ['database'],
    ready: async (ctx, request) => ({
      lacks: [
        { kind: 'server', message: `the server refused ${ctx.secrets.password} for ${request.names.slot}` },
        {
          kind: 'owner-runs',
          message: 'an owner makes the publication',
          statement: `create publication for table ${ctx.secrets.password}`,
        },
      ],
      statements: [
        {
          does: `Makes the slot for ${ctx.secrets.password}`,
          statement: `make ${request.names.slot} ${ctx.secrets.password}`,
          runBy: 'etlo',
        },
      ],
    }),
    async *read(ctx, { approval }) {
      handed.push(approval)
      const held = inTheDatabase.beforeMakingTheSlot
      if (held) {
        held.waiting.resolve()
        await Promise.race([held.go.promise, hangUntilStopped(ctx)])
      }
      if (approval.status === 'approved') {
        inTheDatabase.slots.add(slotIn(ctx.config.database, approval.names.slot))
      }
      yield* []
    },
    cleanUp: async (ctx, request) => {
      cleaning.asked.push(request.names)
      if (cleaning.unreachable) throw new Error(`the database refused ${ctx.secrets.password}`)
      if (!cleaning.answers) await hangUntilStopped(ctx)
      inTheDatabase.slots.delete(slotIn(ctx.config.database, request.names.slot))
      return cleaning.left.map((left) => ({
        ...left,
        what: left.what.replace('$password', ctx.secrets.password!),
        statement: left.statement.replace('$password', ctx.secrets.password!),
      }))
    },
  },
})

const replicated = { name: 'Replicated', connector: 'replicating', config: { changes: 'replication' } }

function engineWithReplication() {
  return openTestEngine({ ...inProcess([replicating]), blank: true })
}

async function replicatedSource(engine: Awaited<ReturnType<typeof engineWithReplication>>) {
  const created = await engine.createSource(owner, {
    ...replicated,
    config: { ...replicated.config, password: PASSWORD },
    approvedReplication: names,
  })
  await engine.sync(owner, created.result.id)
  return created.result.id
}

const slotLeft: LeftInSource = {
  what: "The replication slot etlo_probe is still in the database (couldn't sign in with $password)",
  statement: "select pg_drop_replication_slot('etlo_probe') -- $password",
  madeBy: 'etlo',
}

describe('the approved statements of logical replication', () => {
  test('a source file that claims an approval approves nothing: the read is told it was never approved', async () => {
    const engine = await engineWithReplication()
    const claimed = { ...replicated, approvedReplication: names, _replication: names }
    await workspaceOf(engine).saveSource({
      id: 'forged',
      ...claimed,
      config: { ...claimed.config, approvedReplication: names, _replication: JSON.stringify(names) },
    })
    handed.length = 0

    await engine.sync(owner, 'forged')

    expect(handed).toEqual([{ status: 'not-approved' }])
  })

  test('an approval is kept with the credentials, out of the project, reaches the read, and goes with the source', async () => {
    const engine = await openTestEngine({ ...inProcess([replicating]), blank: true })
    const secrets = engine['options'].secrets
    const created = await engine.createSource(owner, {
      ...replicated,
      config: { ...replicated.config, password: PASSWORD },
      approvedReplication: names,
    })
    const { id } = created.result
    handed.length = 0
    await engine.sync(owner, id)

    expect(handed.at(-1)).toEqual({ status: 'approved', names })
    expect(JSON.stringify(await workspaceOf(engine).source(id))).not.toContain(names.slot)
    expect(await secrets.get(id, '_replication')).toContain(names.slot)
    await engine.deleteSource(owner, id)
    expect(await secrets.get(id, '_replication')).toBeNull()
  })

  test('deleting a source drops what the approved names made, and says what is left over the route, its password masked', async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)
    cleaning.left = [slotLeft]
    const server = serveTestEngine(engine, 't')

    const response = await fetch(`http://127.0.0.1:${server.port}/api/sources/${id}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })

    const body = await response.text()
    expect(response.status).toBe(200)
    expect(cleaning.asked).toEqual([names])
    expect(JSON.parse(body)).toEqual({
      ok: true,
      left: [
        {
          kind: 'statement',
          ...slotLeft,
          what: expect.stringContaining('The replication slot etlo_probe is still'),
          statement: "select pg_drop_replication_slot('etlo_probe') -- ***",
        },
      ],
    })
    expect(body).not.toContain(PASSWORD)
    expect(await workspaceOf(engine).source(id)).toBeUndefined()
  })

  test('deleting a source whose statements were never approved runs nothing in the database', async () => {
    const engine = await engineWithReplication()
    await workspaceOf(engine).saveSource({ id: 'unapproved', ...replicated })

    expect(await engine.deleteSource(owner, 'unapproved')).toMatchObject({ left: [] })
    expect(cleaning.asked).toEqual([])
  })

  test('turning logical replication off drops what Etlo made and withdraws the approval, so turned on again it reads unapproved', async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)
    const secrets = engine['options'].secrets

    await engine.editSource(owner, id, { config: { changes: 'query' } })

    expect(cleaning.asked).toEqual([names])
    expect(await secrets.get(id, '_replication')).toBeNull()
    await engine.editSource(owner, id, { config: { changes: 'replication' } })
    await engine.sync(owner, id)
    expect(handed.at(-1)).toEqual({ status: 'not-approved' })
  })

  test.each([
    { edit: 'turning logical replication off', config: { changes: 'query' } },
    { edit: 'moving the source to another database', config: { database: 'other' } },
  ])(
    "$edit while what Etlo made can't be dropped goes ahead, and says over the route what is left with the statement that drops it, its password masked",
    async ({ config }) => {
      const engine = await engineWithReplication()
      const id = await replicatedSource(engine)
      cleaning.left = [slotLeft]
      const server = serveTestEngine(engine, 't')

      const response = await fetch(`http://127.0.0.1:${server.port}/api/sources/${id}/settings`, {
        method: 'PUT',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ config }),
      })

      const body = await response.text()
      expect(response.status).toBe(200)
      expect(JSON.parse(body)).toMatchObject({
        source: { id, config },
        left: [
          {
            kind: 'statement',
            what: expect.stringContaining('The replication slot etlo_probe is still'),
            statement: "select pg_drop_replication_slot('etlo_probe') -- ***",
            madeBy: 'etlo',
          },
        ],
      })
      expect(body).not.toContain(PASSWORD)
      expect((await workspaceOf(engine).source(id))?.config).toMatchObject(config)
      expect(await engine['options'].secrets.get(id, '_replication')).toBeNull()
    },
  )

  test("an edit that moves the source while its old database can't be reached goes ahead, and says what may still be there", async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)
    cleaning.unreachable = true

    const moved = await engine.editSource(owner, id, { config: { database: 'other' } })

    expect(moved.left).toEqual([
      {
        kind: 'unchecked',
        what: expect.stringContaining(
          "Etlo couldn't run the Replicating connector to drop the replication slot etlo_probe",
        ),
      },
    ])
    expect(JSON.stringify(moved.left)).toContain('the database refused ***')
    expect(JSON.stringify(moved.left)).not.toContain(PASSWORD)
    expect((await workspaceOf(engine).source(id))?.config.database).toBe('other')
  })

  test('an edit that turns logical replication off and is then refused drops nothing and keeps the approval', async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)

    const refused = engine.editSource(owner, id, {
      config: { changes: 'query' },
      streams: { unknown: { enabled: true } },
    })

    await expect(refused).rejects.toThrow('has no stream list')
    expect(cleaning.asked).toEqual([])
    expect(await engine['options'].secrets.get(id, '_replication')).toContain(names.slot)
  })

  test('a cleanup the old database never answers is stopped at its deadline: the edit and the deletion say what may still be there, and the source syncs again', async () => {
    const engine = await openTestEngine({
      ...inProcess([replicating]),
      blank: true,
      limits: { cleanUpTimeMs: 100 },
    })
    const id = await replicatedSource(engine)
    cleaning.answers = false

    const moved = await engine.editSource(owner, id, { config: { database: 'other' } })
    expect(moved.left).toEqual([
      { kind: 'unchecked', what: expect.stringContaining("the database didn't answer within") },
    ])
    expect((await engine.sync(owner, id)).status).toBe('succeeded')

    const again = { slot: 'etlo_again', publication: 'etlo_again' }
    await engine.editSource(owner, id, { config: { database: 'again' }, approvedReplication: again })
    const deleted = await engine.deleteSource(owner, id)
    expect(deleted.left).toEqual([
      { kind: 'unchecked', what: expect.stringContaining("the database didn't answer within") },
    ])
  })

  test("an edit that moves the source and can't write its file keeps the approval it had, so a sync of the old settings makes nothing under the new names", async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)
    workspaceOf(engine).saveSource = async () => {
      throw new Error('ENOSPC: no space left on device')
    }

    const moved = { slot: 'etlo_moved', publication: 'etlo_moved' }
    const edit = engine.editSource(owner, id, { config: { database: 'other' }, approvedReplication: moved })
    await expect(edit).rejects.toThrow('ENOSPC')
    await engine.sync(owner, id)

    expect(cleaning.asked).toEqual([])
    expect(handed.at(-1)).toEqual({ status: 'approved', names })
    expect([...inTheDatabase.slots]).toEqual([slotIn('first', names.slot)])
  })

  test('moving a replicated source to another database drops what Etlo made in the first and asks for the approval again', async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)

    await engine.editSource(owner, id, { config: { database: 'other' } })
    await engine.sync(owner, id)

    expect(cleaning.asked).toEqual([names])
    expect(handed.at(-1)).toEqual({ status: 'not-approved' })
    const again = { slot: 'etlo_other', publication: 'etlo_other' }
    await engine.editSource(owner, id, { config: { database: 'again' }, approvedReplication: again })
    await engine.sync(owner, id)
    expect(handed.at(-1)).toEqual({ status: 'approved', names: again })
  })

  test('an edit that moves a source while its first sync waits to make its slot stops that sync, and leaves no slot in the old database', async () => {
    const engine = await engineWithReplication()
    const held = { waiting: Promise.withResolvers<void>(), go: Promise.withResolvers<void>() }
    inTheDatabase.beforeMakingTheSlot = held
    const created = await engine.createSource(owner, {
      ...replicated,
      config: { ...replicated.config, password: PASSWORD },
      approvedReplication: names,
    })
    const { id } = created.result
    await held.waiting.promise

    await engine.editSource(owner, id, { config: { database: 'other' } })
    held.go.resolve()
    await until(
      () => engine.isSyncing(owner, id),
      (syncing) => !syncing,
    )

    expect([...inTheDatabase.slots]).toEqual([])
  })

  test('a sync waiting for its turn while an edit moves the source to another database never reaches its connector with the new approval', async () => {
    const [lineHeld, turnTaken] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    const holdingTheLine = defineConnector({
      id: 'holding',
      name: 'Holding',
      version: '1.0.0',
      description: 'test',
      hosts: [],
      configFields: [],
      discover: async () => [
        { name: 'rows', primaryKey: ['id'], columns: { id: 'BIGINT' }, syncMode: 'snapshot' },
      ],
      async *read(ctx) {
        lineHeld.resolve()
        await Promise.race([turnTaken.promise, hangUntilStopped(ctx)])
        yield* []
      },
    })
    const store = memorySecrets()
    const approvalSaved = { hook: async () => {} }
    const secrets: SecretStore = {
      ...store,
      set: async (scope, key, value) => {
        await store.set(scope, key, value)
        if (key === '_replication') await approvalSaved.hook()
      },
    }
    const engine = await openTestEngine({
      ...inProcess([replicating, holdingTheLine]),
      secrets,
      syncLineOfTheProcess: new SyncLine(1),
    })
    const id = await replicatedSource(engine)
    await engine.createSource(owner, { name: 'Holding', connector: 'holding', config: {} })
    const reads = handed.length
    await lineHeld.promise
    void engine.sync(owner, id)
    await until(() => engine.syncProgress(id)?.queued, Boolean)
    approvalSaved.hook = async () => {
      turnTaken.resolve()
      await until(
        () => handed.length > reads || !engine.isSyncing(owner, id),
        (over) => over,
      )
    }

    const moved = { slot: 'etlo_moved', publication: 'etlo_moved' }
    await engine.editSource(owner, id, { config: { database: 'other' }, approvedReplication: moved })

    expect([...inTheDatabase.slots]).toEqual([])
  })

  test.each(builtInConnectors.filter(({ sourceRead }) => sourceRead))(
    "the approval of $name's statements is for one server reached one way: every setting that picks the address it dials, or the tunnel it goes through, withdraws it",
    ({ hosts, configFields, sourceRead }) => {
      const dialled = hosts.flatMap((host) => [...host.matchAll(/config\.(\w+)/g)].map(([, key]) => key))
      const route = configFields.some(({ key }) => key === CONNECT_KEY) ? [CONNECT_KEY] : []

      expect(sourceRead?.databaseBy).toEqual(expect.arrayContaining([...dialled, ...route]))
    },
  )

  test('turning logical replication off leaves a publication an owner made, and goes ahead', async () => {
    const engine = await engineWithReplication()
    const id = await replicatedSource(engine)
    cleaning.left = [
      { what: 'The publication etlo_probe was made by admin', statement: 'drop', madeBy: 'owner' },
    ]

    await engine.editSource(owner, id, { config: { changes: 'query' } })

    expect((await workspaceOf(engine).source(id))?.config.changes).toBe('query')
  })

  test("the agent's add_source can't approve the statements", async () => {
    const engine = await engineWithReplication()
    const model = new MockLanguageModelV4({ doStream: async () => ({ stream: new ReadableStream() }) })
    const addSource = buildAgent(engine, model, { principal: owner, timezone: UTC }).tools.add_source
    const parsed = (addSource.inputSchema as z.ZodType).parse({
      ...replicated,
      approvedReplication: names,
    }) as Record<string, unknown>
    expect(Object.keys(parsed)).not.toContain('approvedReplication')
  })

  test('the readiness route is for whoever manages sources, and masks a secret in what the server said', async () => {
    const engine = await engineWithReplication()
    const draft = { connector: 'replicating', config: { changes: 'replication', password: PASSWORD } }
    const asMember = serveTestEngine(engine, 't', anyoneAs(member))
    const refused = await fetch(`http://127.0.0.1:${asMember.port}/api/sources/readiness`, {
      method: 'POST',
      headers: { authorization: 'Bearer member', 'content-type': 'application/json' },
      body: JSON.stringify(draft),
    })
    expect(refused.status).toBe(403)

    const asOwner = serveTestEngine(engine, 't')
    const answered = await fetch(`http://127.0.0.1:${asOwner.port}/api/sources/readiness`, {
      method: 'POST',
      headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
      body: JSON.stringify(draft),
    })
    const body = await answered.text()
    expect(answered.status).toBe(200)
    expect(body).toContain('the server refused')
    expect(body).not.toContain(PASSWORD)
  })

  test("refuses names for a slot or publication that aren't Etlo's own, so an approval can't drop another's", async () => {
    const engine = await engineWithReplication()
    const server = serveTestEngine(engine, 't')
    const before = await workspaceOf(engine).sources()
    for (const approvedReplication of [
      { slot: 'pg_main', publication: 'etlo_probe' },
      { slot: 'etlo_probe', publication: 'etlo_x"; drop table users; --' },
    ]) {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/sources`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ ...replicated, approvedReplication }),
      })
      expect(response.status).toBe(400)
    }
    expect(await workspaceOf(engine).sources()).toEqual(before)
  })

  test("refuses an approval that names another source's slot or publication, so a save can't have a sync drop it", async () => {
    const engine = await engineWithReplication()
    const first = await replicatedSource(engine)
    const second = await engine.createSource(owner, {
      ...replicated,
      name: 'Second',
      config: { ...replicated.config, password: PASSWORD },
      approvedReplication: { slot: 'etlo_second', publication: 'etlo_second' },
    })
    const server = serveTestEngine(engine, 't')
    const send = (method: string, path: string, body: object) =>
      fetch(`http://127.0.0.1:${server.port}${path}`, {
        method,
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    const before = await workspaceOf(engine).sources()

    for (const approvedReplication of [names, { slot: 'etlo_third', publication: names.publication }]) {
      const added = await send('POST', '/api/sources', { ...replicated, name: 'Third', approvedReplication })
      const moved = await send('PUT', `/api/sources/${second.result.id}/settings`, {
        config: { database: 'other' },
        approvedReplication,
      })
      expect([added.status, moved.status]).toEqual([400, 400])
      expect(await moved.text()).toContain(`source ${first}`)
    }
    expect(await workspaceOf(engine).sources()).toEqual(before)
    expect(await engine['options'].secrets.get(second.result.id, '_replication')).toContain('etlo_second')
  })
})
