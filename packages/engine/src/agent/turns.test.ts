import { afterEach, expect, test } from 'bun:test'
import { setImmediate } from 'node:timers/promises'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MetaDatabase } from '../db/meta/index.ts'
import { FS_ON_THE_THREAD_POOL, History, StaleHead } from '../workspace/history.ts'
import { DirectChanges, HeldByAgentTurn, type ProjectChanges } from '../workspace/project-change.ts'
import { loggerFor } from '../shared/log.ts'
import { cleanup, member, onCleanup, owner, principal } from '../testing/harness.ts'
import type { EngineEvent } from '../shared/types.ts'
import type { AgentUIMessage } from './agent.ts'
import { AgentTurns, ThreadNotFound } from './turns.ts'

afterEach(cleanup)

class BrittleHistory extends History {
  failure: string | undefined

  override commit(...args: Parameters<History['commit']>) {
    if (this.failure === undefined) return super.commit(...args)
    const message = this.failure
    this.failure = undefined
    return Promise.reject(new Error(message))
  }
}

async function openTurns() {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-turns-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const history = new BrittleHistory(dir, FS_ON_THE_THREAD_POOL)
  await history.init()
  onCleanup(() => history.close())
  const meta = MetaDatabase.open(join(dir, 'meta.sqlite'))
  onCleanup(() => meta.close())
  const events: EngineEvent[] = []
  const turns = new AgentTurns({
    history,
    chat: meta.chat,
    emit: (event) => events.push(event),
    log: loggerFor(() => {}),
    toolNames: () => ['list_tables'],
    values: { beforeChange: async () => {}, drop: () => {}, kept: async () => ({ kind: 'nothing-to-show' }) },
  })
  const direct = new DirectChanges({ history, emit: (event) => events.push(event), held: turns.changes })
  return { turns, direct, history, meta, events, dir }
}

interface WriteOptions {
  fail?: boolean
  expectHead?: string
}

function writeModel(
  changes: ProjectChanges,
  dir: string,
  name: string,
  { fail = false, expectHead }: WriteOptions = {},
) {
  return changes.make({
    paths: [`models/${name}.sql`],
    message: `Saved model ${name}`,
    by: owner.subject,
    expectHead,
    run: async () => {
      await mkdir(join(dir, 'models'), { recursive: true })
      await writeFile(join(dir, 'models', `${name}.sql`), 'select 1 as x\n')
      if (fail) throw new Error('the build failed halfway')
    },
  })
}

function turnEvents(events: EngineEvent[]) {
  const turnsOnly = events.filter((event) => event.type === 'agent-turn')
  return turnsOnly.map((event) => `${event.status}:${event.by.id}`)
}

const settled = () => setImmediate()

test('a second turn waits for the first to end, then holds the lock', async () => {
  const { turns, events } = await openTurns()
  await turns.beginAgentTurn(owner, 'turn-1')
  let memberHolds = false
  const waiting = turns.beginAgentTurn(member, 'turn-2').then(() => {
    memberHolds = true
  })
  await settled()
  expect(memberHolds).toBe(false)
  expect(turns.current?.id).toBe(owner.subject.id)

  await turns.endAgentTurn(owner, 'turn-1', 'first')
  await waiting
  expect(memberHolds).toBe(true)
  expect(turns.current?.id).toBe(member.subject.id)
  await turns.endAgentTurn(member, 'turn-2', 'second')
  expect(turns.current).toBeUndefined()
  expect(turnEvents(events)).toEqual([
    'started:test-owner',
    'ended:test-owner',
    'started:test-member',
    'ended:test-member',
  ])
})

test('a waiter aborted before its turn never holds the lock, and the waiter behind it still gets it', async () => {
  const { turns, events } = await openTurns()
  const admin = principal('admin')
  await turns.beginAgentTurn(owner, 'turn-1')
  const cancelled = new AbortController()
  const aborted = turns.beginAgentTurn(member, 'turn-cancelled', cancelled.signal)
  const behind = turns.beginAgentTurn(admin, 'turn-2')
  cancelled.abort()
  await expect(aborted).rejects.toThrow('cancelled before its turn started')
  expect(turns.current?.id).toBe(owner.subject.id)

  await turns.endAgentTurn(owner, 'turn-1', 'first')
  await behind
  expect(turns.current?.id).toBe(admin.subject.id)
  await turns.endAgentTurn(admin, 'turn-2', 'second')
  expect(turnEvents(events)).toEqual([
    'started:test-owner',
    'ended:test-owner',
    'started:test-admin',
    'ended:test-admin',
  ])
})

test('an already-aborted request never waits, and the lock is free for the next turn', async () => {
  const { turns, events } = await openTurns()
  const controller = new AbortController()
  controller.abort()
  await expect(turns.beginAgentTurn(member, 'turn-cancelled', controller.signal)).rejects.toThrow('cancelled')
  expect(turns.current).toBeUndefined()

  const taking = turns.beginAgentTurn(owner, 'turn-1')
  await settled()
  expect(turns.current?.id).toBe(owner.subject.id)
  await taking
  await turns.endAgentTurn(owner, 'turn-1', 'x')
  expect(turnEvents(events)).toEqual(['started:test-owner', 'ended:test-owner'])
})

test('only the holder may end a turn; another principal is refused and the lock stays held', async () => {
  const { turns } = await openTurns()
  await turns.beginAgentTurn(owner, 'turn-1')
  await expect(turns.endAgentTurn(member, 'turn-1', 'not mine')).rejects.toThrow(
    "The current agent turn is Test owner's; only its own request may end it",
  )
  expect(turns.current?.id).toBe(owner.subject.id)
  await turns.endAgentTurn(owner, 'turn-1', 'mine')
  expect(turns.current).toBeUndefined()
  await expect(turns.endAgentTurn(owner, 'turn-2', 'again')).rejects.toThrow('No agent turn is in progress')
})

test('ending a turn a second time leaves the next turn of the same user holding the lock', async () => {
  const { turns, history, dir } = await openTurns()
  await turns.beginAgentTurn(owner, 'turn-1')
  await turns.endAgentTurn(owner, 'turn-1', 'first')
  await turns.beginAgentTurn(owner, 'turn-2')
  await writeModel(turns.changes, dir, 'second')

  await expect(turns.endAgentTurn(owner, 'turn-1', 'first')).rejects.toThrow(
    'Agent turn turn-1 is not the one in progress',
  )
  expect(turns.current?.id).toBe(owner.subject.id)
  await turns.endAgentTurn(owner, 'turn-2', 'second')
  const [entry] = await history.log(1)
  expect(entry).toMatchObject({ title: 'Agent: second', turnId: 'turn-2' })
})

test('the lock is released when the commit throws, at the start of a turn and at its end', async () => {
  const { turns, direct, history, meta, events, dir } = await openTurns()
  history.failure = 'disk full'
  await expect(turns.beginAgentTurn(owner, 'turn-1')).rejects.toThrow('disk full')
  expect(turns.current).toBeUndefined()

  await turns.beginAgentTurn(owner, 'turn-1')
  await writeModel(turns.changes, dir, 'one')
  history.failure = 'index locked'
  await expect(turns.endAgentTurn(owner, 'turn-1', 'x')).rejects.toThrow('index locked')
  expect(turns.current).toBeUndefined()
  await expect(writeModel(direct, dir, 'one')).resolves.toMatchObject({ head: expect.any(String) })
  expect(meta.chat.turns(10).map((turn) => turn.id)).toEqual(['turn-1'])

  await turns.beginAgentTurn(member, 'turn-2')
  expect(turns.current?.id).toBe(member.subject.id)
  await turns.endAgentTurn(member, 'turn-2', 'y')
  expect(turnEvents(events)).toEqual([
    'started:test-owner',
    'ended:test-owner',
    'started:test-owner',
    'ended:test-owner',
    'started:test-member',
    'ended:test-member',
  ])
})

test("another user's thread is not found, whether read, continued or deleted", async () => {
  const { turns } = await openTurns()
  const { record: thread } = await turns.openThread(owner, undefined)
  await turns.beginAgentTurn(owner, 'turn-1')
  const hello = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi there' }] } as AgentUIMessage
  await turns.endAgentTurn(owner, 'turn-1', 'hi there', { thread, messages: [hello] })

  expect(await turns.threads(owner)).toEqual([
    { id: thread.id, title: 'hi there', updatedAt: expect.any(String) },
  ])
  expect((await turns.thread(owner, thread.id)).messages).toEqual([hello])

  expect(await turns.threads(member)).toEqual([])
  await expect(turns.thread(member, thread.id)).rejects.toBeInstanceOf(ThreadNotFound)
  await expect(turns.openThread(member, thread.id)).rejects.toBeInstanceOf(ThreadNotFound)
  await expect(turns.deleteThread(member, thread.id)).rejects.toBeInstanceOf(ThreadNotFound)
  expect(await turns.openThread(owner, thread.id)).toMatchObject({
    record: { id: thread.id, title: 'hi there' },
    messages: [hello],
  })
  await turns.deleteThread(owner, thread.id)
  await expect(turns.thread(owner, thread.id)).rejects.toBeInstanceOf(ThreadNotFound)
})

test('a stored step of a tool this version does not have is read as a step of an unavailable tool', async () => {
  const { turns } = await openTurns()
  const { record: thread } = await turns.openThread(owner, undefined)
  await turns.beginAgentTurn(owner, 'turn-1')
  const question = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'what is there?' }] }
  const listed = {
    type: 'tool-list_tables',
    toolCallId: 'c1',
    state: 'output-available',
    input: {},
    output: [],
  }
  const customized = {
    toolCallId: 'c2',
    state: 'output-available',
    input: { id: 'github' },
    output: { saved: true },
  }
  const said = { type: 'text', text: 'Two tables.' }
  const answer = {
    id: 'a1',
    role: 'assistant',
    parts: [listed, { type: 'tool-customize_connector', ...customized }, said],
  }
  const messages = [question, answer] as unknown as AgentUIMessage[]
  await turns.endAgentTurn(owner, 'turn-1', 'what is there?', { thread, messages })

  const unavailable = { type: 'dynamic-tool', toolName: 'customize_connector', dynamic: false, ...customized }
  const read: unknown = (await turns.thread(owner, thread.id)).messages
  expect(read).toEqual([question, { ...answer, parts: [listed, unavailable, said] }])
  const opened: unknown = (await turns.openThread(owner, thread.id)).messages
  expect(opened).toEqual(read)
})

test('a thread opened without an id is created, and removed again by a turn that never answered', async () => {
  const { turns, meta } = await openTurns()
  const { record: thread, messages } = await turns.openThread(owner, undefined)
  expect(messages).toEqual([])
  expect(thread).toMatchObject({ userId: owner.subject.id, title: null })
  expect(meta.chat.threadRecord(thread.id)).toEqual(thread)

  await turns.beginAgentTurn(owner, 'turn-1')
  await turns.endAgentTurn(owner, 'turn-1', 'never answered', { thread })
  expect(meta.chat.threadRecord(thread.id)).toBeUndefined()
  expect(await turns.threads(owner)).toEqual([])
  expect(meta.chat.turns(10).map((turn) => turn.threadId)).toEqual([thread.id])
})

test("a turn's commit holds exactly the paths its changes recorded, even one that failed halfway", async () => {
  const { turns, direct, history, dir } = await openTurns()
  await turns.beginAgentTurn(owner, 'turn-1')
  await writeModel(turns.changes, dir, 'kept')
  await expect(writeModel(turns.changes, dir, 'broken', { fail: true })).rejects.toThrow('halfway')
  await mkdir(join(dir, 'dashboards'), { recursive: true })
  await writeFile(join(dir, 'dashboards', 'by_hand.json'), '{}')
  await expect(writeModel(direct, dir, 'kept')).rejects.toBeInstanceOf(HeldByAgentTurn)
  await turns.endAgentTurn(owner, 'turn-1', 'Two models')

  const [entry] = await history.log(1)
  expect(entry).toMatchObject({ title: 'Agent: Two models', turnId: 'turn-1' })
  const paths = await history.changedPaths(entry!.id)
  expect(paths.sort()).toEqual(['models/broken.sql', 'models/kept.sql'])
})

test('a change in a turn needs an open turn of its own user', async () => {
  const { turns, dir } = await openTurns()
  await expect(writeModel(turns.changes, dir, 'early')).rejects.toThrow('No agent turn is in progress')
  await turns.beginAgentTurn(member, 'turn-1')
  const theirs = writeModel(turns.changes, dir, 'theirs')
  await expect(theirs).rejects.toThrow("The current agent turn is Test member's")
  await turns.endAgentTurn(member, 'turn-1', 'nothing')
})

test('a turn that recorded no change makes no commit, even with a hand edit made meanwhile', async () => {
  const { turns, history, dir } = await openTurns()
  const before = await history.log()
  await turns.beginAgentTurn(owner, 'turn-1')
  await mkdir(join(dir, 'models'), { recursive: true })
  await writeFile(join(dir, 'models', 'by_hand.sql'), 'select 1 as x\n')
  await turns.endAgentTurn(owner, 'turn-1', 'Just a question')
  expect(await history.log()).toEqual(before)
})

test('a change in a turn against a stale head is refused and records nothing', async () => {
  const { turns, direct, history, dir } = await openTurns()
  const stale = (await history.head())!
  await writeModel(direct, dir, 'moved_on')
  await turns.beginAgentTurn(owner, 'turn-1')
  const refused = writeModel(turns.changes, dir, 'late', { expectHead: stale })
  await expect(refused).rejects.toBeInstanceOf(StaleHead)
  const mine = await writeModel(direct, dir, 'late')
  expect(mine.commit).not.toBeNull()
  const head = await history.head()
  await turns.endAgentTurn(owner, 'turn-1', 'Too late')
  expect(await history.head()).toBe(head)
})

function refusedChange(changes: ProjectChanges, name: string) {
  return changes.make({
    paths: [`models/${name}.sql`],
    message: `Saved model ${name}`,
    by: owner.subject,
    check: async () => {
      throw new Error('the precondition refused it')
    },
    run: async () => {
      throw new Error('the work ran although the precondition refused it')
    },
  })
}

test('a change in a turn refused by its precondition records nothing', async () => {
  const { turns, direct, history, dir } = await openTurns()
  await turns.beginAgentTurn(owner, 'turn-1')
  await expect(refusedChange(turns.changes, 'refused')).rejects.toThrow('the precondition refused it')
  const mine = await writeModel(direct, dir, 'refused')
  expect(mine.commit).not.toBeNull()
  const head = await history.head()
  await turns.endAgentTurn(owner, 'turn-1', 'Refused')
  expect(await history.head()).toBe(head)
})

test('a direct change refused by its precondition moves no head, not even for a hand edit of its file', async () => {
  const { direct, history, dir } = await openTurns()
  await mkdir(join(dir, 'models'), { recursive: true })
  await writeFile(join(dir, 'models', 'refused.sql'), 'select 2 as x\n')
  const head = await history.head()
  await expect(refusedChange(direct, 'refused')).rejects.toThrow('the precondition refused it')
  expect(await history.head()).toBe(head)
})

const hello = { id: 'u1', role: 'user', parts: [{ type: 'text', text: 'hi there' }] } as AgentUIMessage

test('a turn whose row and thread the meta store refuses still commits its changes and releases the lock', async () => {
  const { turns, history, meta, dir } = await openTurns()
  const { record: thread } = await turns.openThread(owner, undefined)
  meta.chat.recordTurn = () => {
    throw new Error('database is locked')
  }
  meta.chat.saveThread = () => {
    throw new Error('database is locked')
  }
  await turns.beginAgentTurn(owner, 'turn-1')
  await writeModel(turns.changes, dir, 'kept')

  await turns.endAgentTurn(owner, 'turn-1', 'Keep it', { thread, messages: [hello] })

  expect(turns.current).toBeUndefined()
  const [entry] = await history.log(1)
  expect(entry).toMatchObject({ title: 'Agent: Keep it', turnId: 'turn-1' })
})

test('a new thread can be continued by its id even when the turn that opened it could not save it', async () => {
  const { turns, meta } = await openTurns()
  const { record: thread } = await turns.openThread(owner, undefined)
  meta.chat.saveThread = () => {
    throw new Error('disk full')
  }
  await turns.beginAgentTurn(owner, 'turn-1')
  await turns.endAgentTurn(owner, 'turn-1', 'hi there', { thread, messages: [hello] })

  expect(await turns.openThread(owner, thread.id)).toMatchObject({ record: { id: thread.id }, messages: [] })
})
