import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import {
  CommittedStates,
  errorMessage,
  isParentFailed,
  keepCredential,
  parentFailureOf,
  redact,
  testLimits,
  testSession,
  type CallContext,
  type ConnectorSpec,
  type ReadMessage,
  type SessionLimits,
  type SourceReadMessage,
} from '@etlo/connector-sdk'
import { parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import { SYNC_WINDOW } from '../connector-side/connector-process.ts'
import {
  CHANNEL_CLOSED_EXIT_CODE,
  CHANNEL_CLOSED_MARKER,
  connectors,
  SECRET_SAVED_MARKER,
  UNTRUSTED_SYSTEM_AUTHORITIES,
} from '../testing/connectors.ts'
import { InProcessLauncher, testConnectorEntry, until } from '../testing/harness.ts'
import type { ConnectorLauncher, ConnectorSession } from './launcher.ts'
import { SubprocessLauncher } from './subprocess-launcher.ts'

let api: ReturnType<typeof Bun.serve>
let sent: string[] = []
beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      sent.push(pathname)
      if (pathname === '/empty') return Response.json({ items: [] })
      if (pathname === '/down') return new Response('Service Unavailable', { status: 503 })
      if (pathname === '/missing') return new Response('Not Found', { status: 404 })
      return Response.json({ items: [{ id: 1 }, { id: 2 }, { id: 3 }] })
    },
  })
})
beforeEach(() => {
  sent = []
})
afterAll(() => api.stop(true))

const inProcess = new InProcessLauncher(connectors)
const subprocess = new SubprocessLauncher({ testEntry: testConnectorEntry })
const GRACE_MS = 50
const impatient = new SubprocessLauncher({ testEntry: testConnectorEntry, limits: { graceMs: GRACE_MS } })

function localConnector(paths: string[], extra: Record<string, unknown> = {}): LaunchTarget {
  const parsed = parseConnectorSpec({
    id: 'local',
    name: 'Local',
    version: '1.0.0',
    description: 'test',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${api.port}`,
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: paths.map((path) => ({
      name: path.slice(1),
      path,
      records: 'items',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, updated: { type: 'string', format: 'date-time' } },
      },
      ...extra,
    })),
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((problem) => problem.message).join('; '))
  const spec: ConnectorSpec = parsed.spec
  return { kind: 'declarative', spec, scripts: {} }
}

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true })
})

function markersFolder() {
  const folder = mkdtempSync(join(tmpdir(), 'etlo-markers-'))
  folders.push(folder)
  return folder
}

function startFor(config: Record<string, unknown>): SessionStart {
  return {
    config,
    secrets: { token: 'tok-secret-1' },
    hosts: [{ host: '127.0.0.1', kind: 'fixed' }],
    hostKeys: {},
    guard: { allowPrivateNetwork: true, networkAccess: 'private' },
    fileAccess: 'process',
    limits: {},
  }
}

function listening() {
  const heard: unknown[][] = []
  const ctx: CallContext = {
    secrets: { token: 'tok-secret-1' },
    signal: new AbortController().signal,
    log: (message) => heard.push(['log', message]),
    debug: (message) => heard.push(['debug', message.replace(/ in \d+ ms/, ' in … ms')]),
    trace: (event) => heard.push(['trace', event.type === 'request' ? { ...event, ms: 0 } : event]),
    waitingUntil: (until) => heard.push(['waitingUntil', until]),
    credentialObtained: (value) => heard.push(['credentialObtained', value]),
    inspect: (stream, records, mapped) => heard.push(['inspect', stream, records, mapped]),
    partitionsRead: (stream, info) => heard.push(['partitionsRead', stream, info]),
  }
  return { ctx, heard }
}

async function everyCall(launcher: ConnectorLauncher, target: LaunchTarget, start: SessionStart) {
  const session = await launcher.open(target, start)
  const { ctx, heard } = listening()
  try {
    const check = await session.check(ctx).then(
      () => 'passed',
      (error: unknown) => errorMessage(error),
    )
    const streams = await session.discover(ctx, { landed: [] })
    const messages: ReadMessage[] = []
    for (const stream of streams) {
      for await (const message of session.read(ctx, { stream, state: undefined })) messages.push(message)
    }
    const planned = await session.plannedRequests()
    return { check, streams, messages, planned, heard }
  } finally {
    await session.close()
  }
}

async function readWholeSource(launcher: ConnectorLauncher) {
  const session = await launcher.open({ kind: 'builtin', id: 'test_committing' }, startFor({}))
  const { ctx, heard } = listening()
  const committed = new CommittedStates()
  const messages: SourceReadMessage[] = []
  try {
    const streams = await session.discover(ctx, { landed: [] })
    for await (const message of session.readSource(ctx, {
      streams,
      state: { at: 0 },
      committed,
      approval: { status: 'not-approved' },
      missedChanges: [],
    })) {
      messages.push(message)
      if (message.type === 'checkpoint') committed.committed(message.state)
    }
    return { messages, heard }
  } finally {
    committed.end()
    await session.close()
  }
}

describe('a session in a subprocess answers as one in the engine', () => {
  test('a read for the whole source: its records name their table, and each committed checkpoint reaches the connector', async () => {
    const local = await readWholeSource(inProcess)
    const isolated = await readWholeSource(subprocess)

    expect(isolated).toEqual(local)
    expect(
      isolated.messages.map((message) => (message.type === 'records' ? message.stream : message)),
    ).toEqual([
      'items',
      'others',
      { type: 'checkpoint', state: { at: 1 } },
      'items',
      'others',
      { type: 'checkpoint', state: { at: 2 } },
    ])
    expect(isolated.heard).toEqual([
      ['log', 'committed {"at":1}, read from {"at":0}'],
      ['log', 'committed {"at":2}, read from {"at":0}'],
    ])
  })

  test('a built-in: check, discover, read and every callback', async () => {
    const target: LaunchTarget = { kind: 'builtin', id: 'test_chatty' }
    const start = startFor({ url: `http://127.0.0.1:${api.port}` })

    const local = await everyCall(inProcess, target, start)
    const isolated = await everyCall(subprocess, target, start)

    expect(isolated).toEqual(local)
    expect(isolated.messages).toEqual([
      { type: 'records', records: [{ id: 1 }, { id: 2 }, { id: 3 }] },
      { type: 'checkpoint', state: { after: 3 } },
    ])
    expect(isolated.heard.map(([hook]) => hook)).toEqual([
      'log',
      'debug',
      'waitingUntil',
      'credentialObtained',
      'trace',
      'trace',
      'inspect',
    ])
  })

  test("a built-in's failing check: the same refusal, masked as it crosses", async () => {
    const target: LaunchTarget = { kind: 'builtin', id: 'test_chatty' }
    const start = startFor({ url: `http://127.0.0.1:${api.port}`, fail: 'yes' })

    const local = await everyCall(inProcess, target, start)
    const isolated = await everyCall(subprocess, target, start)

    expect(local.check).toBe('the API refused the token tok-secret-1')
    expect(isolated.check).toBe(redact(local.check, start.secrets))
    expect(isolated.check).toBe('the API refused the token ***')
    expect({ ...isolated, check: null }).toEqual({ ...local, check: null })
  })

  test("a declarative connector: its calls, the trace of its requests, and a test's planned requests", async () => {
    const target = localConnector(['/items'])
    const start = startFor({})

    const local = await everyCall(inProcess, target, start)
    const isolated = await everyCall(subprocess, target, start)

    expect(isolated).toEqual(local)
    const records = [1, 2, 3].map((id) => ({ id, updated: null }))
    expect(isolated.messages[0]).toEqual({ type: 'records', records })
    expect(isolated.planned).toEqual([
      { stream: 'items', method: 'GET', url: `http://127.0.0.1:${api.port}/items` },
    ])
    const sent = {
      type: 'request',
      method: 'GET',
      url: `http://127.0.0.1:${api.port}/items`,
      status: 200,
      ms: 0,
    }
    const requests = isolated.heard.filter(([hook, event]) => hook === 'trace' && isRequest(event))
    expect(requests).toEqual([
      ['trace', sent],
      ['trace', sent],
    ])
  })
})

const isRequest = (event: unknown) => (event as { type?: string }).type === 'request'

function quickTestLimits(): SessionLimits {
  const limits = testLimits()
  const requestLimits = limits.requestLimits && { ...limits.requestLimits, backoffMs: 5 }
  return { ...limits, requestLimits }
}

async function testedThrough(
  launcher: ConnectorLauncher,
  target: LaunchTarget,
  config: Record<string, unknown>,
) {
  const start = { ...startFor(config), limits: quickTestLimits() }
  const session = await launcher.open(target, start)
  try {
    const { ctx } = listening()
    const result = await testSession(session, ctx)
    const requests = result.requests.map((request) => ({ ...request, ms: 0 }))
    return { ...result, requests, testedAt: '' }
  } finally {
    await session.close()
  }
}

describe('a test run in a subprocess session', () => {
  test("reports what a test in the engine reports: partitions, inspected records and the requests' list", async () => {
    const target: LaunchTarget = { kind: 'builtin', id: 'test_chatty' }
    const config = { url: `http://127.0.0.1:${api.port}` }

    const local = await testedThrough(inProcess, target, config)
    const isolated = await testedThrough(subprocess, target, config)

    expect(isolated).toEqual(local)
    const [stream] = isolated.streams
    expect(stream).toMatchObject({ stream: 'items', records: 3, complete: true, error: null })
    expect(stream!.partitions).toMatchObject({ from: 'config.url', read: [{ page: 1 }], total: 1 })
    expect(stream!.inferredSchema).not.toBeNull()
    expect(isolated.requests).toEqual([
      { method: 'GET', url: `http://127.0.0.1:${api.port}/items`, status: 200, ms: 0 },
    ])
  })

  test('a read that keeps asking without records stops at its request budget, before the next request is sent', async () => {
    const windows = {
      incremental: {
        cursorField: 'updated',
        param: 'from',
        endParam: 'to',
        step: 'P1D',
        start: '2006-06-01T00:00:00Z',
      },
    }
    const target = localConnector(['/empty'], windows)

    const local = await testedThrough(inProcess, target, {})
    const sentInProcess = sent.length
    sent = []
    const isolated = await testedThrough(subprocess, target, {})

    expect(isolated).toEqual(local)
    expect(sent).toHaveLength(9)
    expect(sentInProcess).toBe(9)
    expect(isolated.streams[0]).toMatchObject({ error: null, complete: false })
  })

  test('an API that is down fails its stream and skips the rest, as in the engine', async () => {
    const target = localConnector(['/down', '/items'])

    const local = await testedThrough(inProcess, target, {})
    const isolated = await testedThrough(subprocess, target, {})

    expect(isolated).toEqual(local)
    expect(isolated.streams[1]!.error).toStartWith('Not tested: the API was down while testing down')
  })
})

test("a connector's process trusts every authority the operating system trusts, beside Bun's own", async () => {
  const session = await subprocess.open({ kind: 'builtin', id: 'test_trusting' }, startFor({}))
  try {
    const tested = await session.test(listening().ctx)
    expect(tested.passed).toEqual([{ stage: 'tls', message: `0 ${UNTRUSTED_SYSTEM_AUTHORITIES}` }])
  } finally {
    await session.close()
  }
})

describe('the protocol', () => {
  test("the connector's fetch in its process reaches only the session's hosts", async () => {
    const start = startFor({ url: `http://localhost:${api.port}` })
    const session = await subprocess.open({ kind: 'builtin', id: 'test_chatty' }, start)
    const { ctx } = listening()
    const read = async () => {
      const [stream] = await session.discover(ctx, { landed: [] })
      for await (const _ of session.read(ctx, { stream: stream!, state: undefined })) continue
    }
    try {
      await expect(read()).rejects.toThrow(`Connector "test_chatty" tried to reach localhost`)
      expect(sent).toEqual([])
    } finally {
      await session.close()
    }
  })

  test('a replaced secret is saved before the connector goes on, which then reads with it', async () => {
    const session = await subprocess.open({ kind: 'builtin', id: 'test_rotating' }, startFor({}))
    const { ctx, heard } = listening()
    ctx.secretReplaced = async (key, value) => {
      // oxlint-disable-next-line etlo/no-sleep-in-tests -- a store slow to save, as a keychain can be
      await Bun.sleep(50)
      heard.push(['saved', key, value])
    }
    try {
      const [stream] = await session.discover(ctx, { landed: [] })
      for await (const _ of session.read(ctx, { stream: stream!, state: undefined })) continue
    } finally {
      await session.close()
    }

    expect(heard).toEqual([
      ['saved', 'token', 'tok-rotated-2'],
      ['log', 'reading with the rotated token'],
    ])
  })

  test("a key the engine won't replace comes back to the connector as the engine's refusal", async () => {
    const session = await subprocess.open(
      { kind: 'builtin', id: 'test_rotating' },
      startFor({ replace: 'url' }),
    )
    const { ctx } = listening()
    ctx.secretReplaced = async (key) => {
      throw new Error(`"${key}" is not one of the connector's secret settings, so it wasn't replaced`)
    }
    const read = async () => {
      const [stream] = await session.discover(ctx, { landed: [] })
      for await (const _ of session.read(ctx, { stream: stream!, state: undefined })) continue
    }
    try {
      await expect(read()).rejects.toThrow(
        `"url" is not one of the connector's secret settings, so it wasn't replaced`,
      )
    } finally {
      await session.close()
    }
  })

  test('a consumer that stops taking batches pauses the read, which goes on once it takes them again', async () => {
    const session = await subprocess.open({ kind: 'builtin', id: 'test_endless' }, startFor({}))
    const { ctx, heard } = listening()
    try {
      const [stream] = await session.discover(ctx, { landed: [] })
      const pages = session.read(ctx, { stream: stream!, state: undefined })[Symbol.asyncIterator]()
      await pages.next()
      await until(
        () => heard.length,
        (pagesRead) => pagesRead >= SYNC_WINDOW,
      )
      // oxlint-disable-next-line etlo/no-sleep-in-tests -- a quiet period: nothing more is read while no batch is taken
      await Bun.sleep(200)

      expect(heard).toHaveLength(SYNC_WINDOW)
      for (let taken = 0; taken < 20; taken++) await pages.next()
      expect(heard.length).toBeGreaterThan(20)
      await pages.return?.()
    } finally {
      await session.close()
    }
  })

  test('a hook that throws in the engine fails the call it fired in, and the session goes on', async () => {
    const session = await subprocess.open({ kind: 'builtin', id: 'test_endless' }, startFor({}))
    const { ctx } = listening()
    ctx.log = (message) => {
      if (message === 'page 2') throw new Error('the log is full')
    }
    const read = async () => {
      const [stream] = await session.discover(ctx, { landed: [] })
      for await (const _ of session.read(ctx, { stream: stream!, state: undefined })) continue
    }
    try {
      await expect(read()).rejects.toThrow('the log is full')
      const streams = await session.discover(ctx, { landed: [] })
      expect(streams.map((stream) => stream.name)).toEqual(['items'])
    } finally {
      await session.close()
    }
  })

  test("an error from the connector arrives masked with the run's secrets, a credential it obtained included", async () => {
    const start = startFor({})
    const session = await subprocess.open({ kind: 'builtin', id: 'test_leaky' }, start)
    const { ctx } = listening()
    ctx.credentialObtained = (value) => {
      keepCredential(start.secrets, value)
    }
    const read = async () => {
      const [stream] = await session.discover(ctx, { landed: [] })
      for await (const _ of session.read(ctx, { stream: stream!, state: undefined })) continue
    }
    try {
      await expect(read()).rejects.toThrow('the API refused ***, then ***')
    } finally {
      await session.close()
    }
  })

  test("a stream whose parent couldn't be read arrives as a parent failure, naming the parent and its error", async () => {
    const target = localConnector(['/missing', '/items'])
    if (target.kind !== 'declarative') throw new Error('a declarative target')
    const [missing, items] = target.spec.streams
    const child = {
      ...items!,
      path: '/items/{{ partition.id }}',
      partition: { type: 'parent', stream: 'missing', values: { id: 'id' } },
    }
    const spec = parseConnectorSpec({ ...target.spec, streams: [missing, child] })
    if ('problems' in spec) throw new Error(spec.problems.map((problem) => problem.message).join('; '))
    const session = await subprocess.open({ kind: 'declarative', spec: spec.spec, scripts: {} }, startFor({}))
    const { ctx } = listening()
    try {
      const error = await readAll(session, ctx, 'items').catch((caught: unknown) => caught)
      expect(isParentFailed(error)).toBe(true)
      expect(parentFailureOf(error)).toEqual({
        parent: 'missing',
        error: expect.stringContaining('HTTP 404'),
      })
    } finally {
      await session.close()
    }
  })
})

async function readAll(session: ConnectorSession, ctx: CallContext, stream: string) {
  const streams = await session.discover(ctx, { landed: [] })
  const schema = streams.find((s) => s.name === stream)!
  for await (const _ of session.read(ctx, { stream: schema, state: undefined })) continue
}

describe('a process that misbehaves', () => {
  test('one killed mid-read fails the read with how it ended', async () => {
    const session = await subprocess.open({ kind: 'builtin', id: 'test_crashing' }, startFor({}))
    const { ctx } = listening()
    try {
      await readAll(session, ctx, 'items')
      await expect(readAll(session, ctx, 'more')).rejects.toThrow(
        'The connector process exited unexpectedly (signal SIGKILL).',
      )
      expect(session.takesCalls()).toBe(false)
      await expect(session.discover(ctx, { landed: [] })).rejects.toThrow(
        'exited unexpectedly (signal SIGKILL)',
      )
    } finally {
      await session.close()
    }
  })

  test.each([
    ['thrown', 'TypeError: a callback nobody awaits threw holding ***'],
    ['rejected', 'Error: a promise nobody awaits rejected holding ***'],
    ['named', 'NamedFor***: a promise nobody awaits rejected'],
  ])(
    'one whose %s error nothing catches fails the read with that error, its name and message masked with the secrets',
    async (stream, reason) => {
      const session = await subprocess.open({ kind: 'builtin', id: 'test_throwing' }, startFor({}))
      const { ctx } = listening()
      try {
        const error = await readAll(session, ctx, stream).catch((caught: unknown) => caught)
        expect(errorMessage(error)).toStartWith(`The connector process crashed: ${reason}.`)
        expect(errorMessage(error)).not.toContain('tok-secret-1')
      } finally {
        await session.close()
      }
    },
  )

  test('one whose channel closes while a secret save is in flight fails the read with how it ended', async () => {
    const markers = markersFolder()
    const session = await subprocess.open(
      { kind: 'builtin', id: 'test_disconnecting' },
      startFor({ markers }),
    )
    const { ctx, heard } = listening()
    ctx.secretReplaced = async (key, value) => {
      await until(() => existsSync(join(markers, CHANNEL_CLOSED_MARKER)), Boolean)
      // oxlint-disable-next-line etlo/no-sleep-in-tests -- the engine's end of the channel closes a turn of its loop after the connector's
      await Bun.sleep(50)
      heard.push(['saved', key, value])
      writeFileSync(join(markers, SECRET_SAVED_MARKER), '')
    }
    try {
      await expect(readAll(session, ctx, 'items')).rejects.toThrow(
        `The connector process exited unexpectedly (exit code ${CHANNEL_CLOSED_EXIT_CODE}).`,
      )
      expect(heard).toContainEqual(['saved', 'token', 'tok-rotated-2'])
    } finally {
      await session.close()
    }
  })

  test('one that closes its channel and keeps running is killed after the grace period, failing its calls', async () => {
    const session = await impatient.open(
      { kind: 'builtin', id: 'test_disconnecting' },
      startFor({ markers: markersFolder() }),
    )
    const { ctx } = listening()
    ctx.secretReplaced = async () => {}
    try {
      await expect(readAll(session, ctx, 'items')).rejects.toThrow(
        'The connector process closed its channel to the engine and kept running, so it was stopped.',
      )
    } finally {
      await session.close()
    }
  })

  test('one stuck in a loop is killed once a stop has gone unanswered for the grace period', async () => {
    const session = await impatient.open({ kind: 'builtin', id: 'test_spinning' }, startFor({}))
    const { ctx } = listening()
    const stop = new AbortController()
    ctx.signal = stop.signal
    const [stream] = await session.discover(ctx, { landed: [] })
    const pages = session.read(ctx, { stream: stream!, state: undefined })[Symbol.asyncIterator]()
    await pages.next()

    const stopped = performance.now()
    stop.abort(new Error('Stopped by hand'))
    await expect(pages.next()).rejects.toThrow('Stopped by hand')
    const waited = performance.now() - stopped

    expect(waited).toBeGreaterThanOrEqual(GRACE_MS - 10)
    expect(waited).toBeLessThan(GRACE_MS + 1000)
    await session.close()
  })

  test('closing one stuck in a loop kills it after the grace period', async () => {
    const session = await impatient.open({ kind: 'builtin', id: 'test_spinning' }, startFor({}))
    const { ctx } = listening()
    const [stream] = await session.discover(ctx, { landed: [] })
    const pages = session.read(ctx, { stream: stream!, state: undefined })[Symbol.asyncIterator]()
    await pages.next()

    const closing = performance.now()
    await session.close()

    expect(performance.now() - closing).toBeGreaterThanOrEqual(GRACE_MS - 10)
    await expect(pages.next()).rejects.toThrow('The session closed')
  })
})

describe('closing a session', () => {
  test("stops the connector's call, which winds down before its process exits", async () => {
    const session = await subprocess.open({ kind: 'builtin', id: 'test_patient' }, startFor({}))
    const { ctx, heard } = listening()
    const [stream] = await session.discover(ctx, { landed: [] })
    const pages = session.read(ctx, { stream: stream!, state: undefined })[Symbol.asyncIterator]()
    await pages.next()

    const closing = performance.now()
    await session.close('The run was stopped')

    expect(heard).toContainEqual(['log', 'stopped: The run was stopped'])
    expect(performance.now() - closing).toBeLessThan(1000)
  })

  test('answers a secret save in flight, so the connector goes on with the saved secret before it exits', async () => {
    const session = await subprocess.open({ kind: 'builtin', id: 'test_rotating' }, startFor({}))
    const { ctx, heard } = listening()
    const saving = Promise.withResolvers<void>()
    const letSaveFinish = Promise.withResolvers<void>()
    ctx.secretReplaced = async (key, value) => {
      saving.resolve()
      await letSaveFinish.promise
      heard.push(['saved', key, value])
    }
    const read = readAll(session, ctx, 'items').catch((error: unknown) => errorMessage(error))
    await saving.promise

    const closing = session.close('The run was stopped')
    await setImmediate()
    letSaveFinish.resolve()
    await closing
    await read

    expect(heard).toEqual([
      ['saved', 'token', 'tok-rotated-2'],
      ['log', 'reading with the rotated token'],
    ])
  })
})

function liveChildren() {
  const listed = Bun.spawnSync(['pgrep', '-P', String(process.pid)]).stdout.toString()
  return listed.split('\n').filter((line) => line.trim() !== '')
}

describe('closing the launcher, as the engine does when it closes', () => {
  test('leaves no live process: an idle one exits, and one stuck in a loop is killed', async () => {
    const launcher = new SubprocessLauncher({ testEntry: testConnectorEntry, limits: { graceMs: GRACE_MS } })
    await launcher.open({ kind: 'builtin', id: 'test_endless' }, startFor({}))
    const stuck = await launcher.open({ kind: 'builtin', id: 'test_spinning' }, startFor({}))
    const { ctx } = listening()
    const read = readAll(stuck, ctx, 'items').catch((error: unknown) => errorMessage(error))
    await until(liveChildren, (children) => children.length === 2)

    await launcher.close()

    expect(liveChildren()).toEqual([])
    expect(await read).toBe('The engine is closing')
    await expect(launcher.open({ kind: 'builtin', id: 'test_endless' }, startFor({}))).rejects.toThrow(
      'The engine is closing',
    )
  })
})
