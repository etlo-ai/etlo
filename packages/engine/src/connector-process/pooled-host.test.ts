import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test'
import { errorMessage, type CallContext, type ConnectorSpec, type ReadMessage } from '@etlo/connector-sdk'
import { parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import type { LaunchTarget, SessionStart } from '../connector-side/session-start.ts'
import { cleanup, onCleanup, until } from '../testing/harness.ts'
import { isPoolableDeclarative } from './pooled-host.ts'
import { SubprocessLauncher } from './subprocess-launcher.ts'

afterEach(cleanup)

let api: ReturnType<typeof Bun.serve>

beforeAll(() => {
  api = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const { pathname } = new URL(request.url)
      const auth = request.headers.get('authorization') ?? ''
      if (pathname === '/fail-with-secret') {
        return new Response(`rejected ${auth}`, { status: 401 })
      }
      const tag = pathname.slice(1)
      return Response.json({ items: [{ id: 1, tag, auth }] })
    },
  })
})

afterAll(() => api.stop(true))

function httpSpec(id: string, paths: string[], extra: Record<string, unknown> = {}): ConnectorSpec {
  const parsed = parseConnectorSpec({
    id,
    name: id,
    version: '1.0.0',
    description: 'test',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${api.port}`,
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    streams: paths.map((path) => ({
      name: path.slice(1).replaceAll('-', '_'),
      path,
      records: 'items',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, tag: { type: 'string' }, auth: { type: 'string' } },
      },
      ...extra,
    })),
  })
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return parsed.spec
}

function startWith(token: string): SessionStart {
  return {
    config: {},
    secrets: { token },
    hosts: [{ host: '127.0.0.1', kind: 'fixed' }],
    hostKeys: {},
    guard: { allowPrivateNetwork: true, networkAccess: 'private' },
    fileAccess: 'process',
    limits: {},
  }
}

function callContext(): CallContext {
  return {
    secrets: {},
    signal: new AbortController().signal,
    log() {},
    debug() {},
  }
}

function liveChildren() {
  const listed = Bun.spawnSync(['pgrep', '-P', String(process.pid)]).stdout.toString()
  return listed
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

describe('isPoolableDeclarative', () => {
  test('pools only pure declarative HTTP connectors without scripts, files, or browser pages', () => {
    const pureHttp: LaunchTarget = { kind: 'declarative', spec: httpSpec('pure', ['/a']), scripts: {} }
    expect(isPoolableDeclarative(pureHttp, undefined)).toBe(true)

    expect(isPoolableDeclarative({ kind: 'builtin', id: 'postgres' }, undefined)).toBe(true)
    expect(isPoolableDeclarative({ kind: 'builtin', id: 'csv' }, undefined)).toBe(true)
    expect(isPoolableDeclarative({ kind: 'builtin', id: 'demo' }, undefined)).toBe(false)

    const scripted: LaunchTarget = {
      kind: 'declarative',
      spec: httpSpec('scripted', ['/a']),
      scripts: { 'a.js': 'export default async function* () {}' },
    }
    expect(isPoolableDeclarative(scripted, undefined)).toBe(false)

    const browserSpec = { ...httpSpec('browser_conn', ['/items']), transport: 'browser' } as ConnectorSpec
    expect(isPoolableDeclarative({ kind: 'declarative', spec: browserSpec, scripts: {} }, undefined)).toBe(
      false,
    )

    const fileSpec = parseConnectorSpec({
      id: 'file_conn',
      name: 'File',
      version: '1.0.0',
      description: 'test',
      hosts: ['example.com'],
      baseUrl: 'https://example.com',
      streams: [
        {
          name: 'items',
          path: '/items.csv',
          file: { format: 'csv' },
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    if ('problems' in fileSpec) {
      throw new Error(`invalid file spec: ${fileSpec.problems.map((p) => p.message).join('; ')}`)
    }
    expect(isPoolableDeclarative({ kind: 'declarative', spec: fileSpec.spec, scripts: {} }, undefined)).toBe(
      false,
    )
  })
})

describe('pooled declarative connector host', () => {
  test('runs multiple concurrent declarative HTTP sessions in one shared subprocess with isolated secrets', async () => {
    const launcher = new SubprocessLauncher({ limits: { graceMs: 200 } })
    onCleanup(() => launcher.close())

    const [s1, s2, s3] = await Promise.all([
      launcher.open(
        { kind: 'declarative', spec: httpSpec('src1', ['/alpha']), scripts: {} },
        startWith('tok-1'),
      ),
      launcher.open(
        { kind: 'declarative', spec: httpSpec('src2', ['/beta']), scripts: {} },
        startWith('tok-2'),
      ),
      launcher.open(
        { kind: 'declarative', spec: httpSpec('src3', ['/gamma']), scripts: {} },
        startWith('tok-3'),
      ),
    ])

    expect(liveChildren()).toHaveLength(1)

    const readOne = async (session: typeof s1) => {
      const ctx = callContext()
      const [stream] = await session.discover(ctx, { landed: [] })
      const messages: ReadMessage[] = []
      for await (const msg of session.read(ctx, { stream: stream!, state: undefined })) messages.push(msg)
      return messages
    }

    const [m1, m2, m3] = await Promise.all([readOne(s1), readOne(s2), readOne(s3)])
    expect(m1).toEqual([{ type: 'records', records: [{ id: 1, tag: 'alpha', auth: 'Bearer tok-1' }] }])
    expect(m2).toEqual([{ type: 'records', records: [{ id: 1, tag: 'beta', auth: 'Bearer tok-2' }] }])
    expect(m3).toEqual([{ type: 'records', records: [{ id: 1, tag: 'gamma', auth: 'Bearer tok-3' }] }])

    await s1.close()
    expect(s2.takesCalls()).toBe(true)
    expect(await readOne(s2)).toEqual([
      { type: 'records', records: [{ id: 1, tag: 'beta', auth: 'Bearer tok-2' }] },
    ])

    await Promise.all([s2.close(), s3.close()])
    await launcher.close()
    await until(liveChildren, (kids) => kids.length === 0)
  })

  test('masks each session error with its own secrets and recovers with a fresh worker after a crash', async () => {
    const launcher = new SubprocessLauncher({ limits: { graceMs: 200 } })
    onCleanup(() => launcher.close())

    const failing = await launcher.open(
      { kind: 'declarative', spec: httpSpec('secret_err', ['/fail-with-secret']), scripts: {} },
      startWith('super-secret-xyz'),
    )
    const ctx = callContext()
    const [stream] = await failing.discover(ctx, { landed: [] })
    const caught = await (async () => {
      for await (const _ of failing.read(ctx, { stream: stream!, state: undefined })) continue
    })().catch((error: unknown) => errorMessage(error))
    expect(caught).not.toContain('super-secret-xyz')
    expect(caught).toContain('401')

    const [workerPid] = liveChildren()
    expect(workerPid).toBeDefined()
    process.kill(Number(workerPid), 'SIGKILL')
    await until(() => !failing.takesCalls(), Boolean)
    await failing.close()

    const recovered = await launcher.open(
      { kind: 'declarative', spec: httpSpec('recovered', ['/ok']), scripts: {} },
      startWith('tok-fresh'),
    )
    const [okStream] = await recovered.discover(callContext(), { landed: [] })
    const rows: ReadMessage[] = []
    for await (const msg of recovered.read(callContext(), { stream: okStream!, state: undefined })) {
      rows.push(msg)
    }
    expect(rows).toEqual([{ type: 'records', records: [{ id: 1, tag: 'ok', auth: 'Bearer tok-fresh' }] }])
    await recovered.close()
    await launcher.close()
    await until(liveChildren, (kids) => kids.length === 0)
  })
})
