import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import git from 'isomorphic-git'
import fs from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { toolOutput } from '../agent/agent-fixtures.ts'
import { NotAMember, PermissionDenied } from '../auth/principal.ts'
import {
  admin,
  anyoneAs,
  cleanup,
  demoEngine,
  member,
  metaOf,
  openTestEngine,
  owner,
  saveSourceSecrets,
  serveTestEngine,
  viewer,
  workspaceOf,
  onceForAllTests,
} from '../testing/harness.ts'
import { apiLinkingToKeyedPath, localServer, keyApi, step } from './fixtures.ts'

afterEach(cleanup)

const sharedEngine = onceForAllTests(() => openTestEngine({ blank: false }))

describe("a source's readers", () => {
  test('GET /api/sources/:id/readers needs a member credential and refuses an unknown source', async () => {
    const engine = await sharedEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, path: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/sources/${path}/readers`, { headers })
    const bearer = { authorization: 'Bearer anything' }

    expect((await get(asViewer.port!, 'demo')).status).toBe(401)
    expect((await get(nobody.port!, 'demo', bearer)).status).toBe(403)
    const unknown = await get(asViewer.port!, 'nope', bearer)
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { error: string }).error).toBe('Unknown source "nope"')
    expect((await get(asViewer.port!, 'demo', bearer)).status).toBe(200)
  })

  test('a delete refused for its readers is a 409 whose message names them and carries no secret', async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi(secret)
    await engine.saveConnector(owner, spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: secret },
    })
    expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')
    await engine.saveModel(owner, 'items', 'select * from keyed.items')
    const server = serveTestEngine(engine)
    const remove = (readers: unknown) =>
      fetch(`http://127.0.0.1:${server.port}/api/sources/keyed`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify({ readers }),
      })

    expect((await remove(['model items'])).status).toBe(400)
    expect((await remove([{ kind: 'table', id: 'items' }])).status).toBe(400)
    const deleted = await remove([])
    expect(deleted.status).toBe(409)
    const { error } = (await deleted.json()) as { error: string }
    expect(error).toContain('they are now read by model items')
    expect(error).not.toContain(secret)
    expect(await workspaceOf(engine).source('keyed')).toBeDefined()
  })
})

describe("a connector's icon", () => {
  test('GET /api/connectors/:id/icon needs a member credential and refuses an unknown connector', async () => {
    const engine = await sharedEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, id: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/connectors/${id}/icon`, { headers })
    const bearer = { authorization: 'Bearer anything' }

    expect((await get(asViewer.port!, 'csv')).status).toBe(401)
    expect((await get(nobody.port!, 'csv', bearer)).status).toBe(403)
    const unknown = await get(asViewer.port!, 'nope', bearer)
    expect(unknown.status).toBe(400)
    expect(((await unknown.json()) as { error: string }).error).toBe('Unknown connector "nope"')
    const known = await get(asViewer.port!, 'csv', bearer)
    expect(known.status).toBe(200)
    expect(await known.json()).toEqual({ svg: expect.stringMatching(/^<svg/) })
  })
})

describe("a change's diff", () => {
  test('GET /api/history/:id needs a member credential and refuses an id that is no full commit id', async () => {
    const engine = await sharedEngine()
    const asViewer = serveTestEngine(engine, 't', anyoneAs(viewer))
    const nobody = serveTestEngine(engine, 't', {
      authenticate: async () => {
        throw new NotAMember()
      },
    })
    const get = (port: number, id: string, headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/history/${id}`, { headers })
    const bearer = { authorization: 'Bearer anything' }
    const [initial] = await engine.historyEntries(owner)
    expect(initial).toBeDefined()

    expect((await get(asViewer.port!, initial!.id)).status).toBe(401)
    expect((await get(nobody.port!, initial!.id, bearer)).status).toBe(403)
    for (const id of ['HEAD', initial!.id.slice(0, 7), '..%2F..%2Fconfig']) {
      const refused = await get(asViewer.port!, id, bearer)
      expect(refused.status).toBe(400)
      expect(((await refused.json()) as { error: string }).error).toStartWith('Unknown change')
    }
    expect((await get(asViewer.port!, initial!.id, bearer)).status).toBe(200)
  })

  test('shows only project files, never one a crafted commit adds elsewhere', async () => {
    const engine = await openTestEngine()
    const dir = workspaceOf(engine).root
    await writeFile(join(dir, 'notes.txt'), 'not a project file')
    await git.add({ fs, dir, filepath: 'notes.txt' })
    const id = await git.commit({
      fs,
      dir,
      message: 'Crafted',
      author: { name: 'x', email: 'x@example.com' },
    })

    expect(await engine.historyDiff(viewer, id)).toEqual([])
    const [crafted] = await engine.historyEntries(viewer)
    expect(crafted).toMatchObject({ files: [] })
  })
})

describe('secrets stay out of run notes', () => {
  test("a retry line with an API key in the URL path an API's link put there is stored masked, and sync_status and sync_history show it masked", async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    let requests = 0
    const { spec } = apiLinkingToKeyedPath(() => {
      requests++
      if (requests > 1) return Response.json({ items: [{ id: 1 }] })
      return new Response('slow down', { status: 429, headers: { 'Retry-After': '0.01' } })
    })
    await engine.saveConnector(owner, spec('pathed'))
    await workspaceOf(engine).saveSource({ id: 'pathed', name: 'Pathed', connector: 'pathed', config: {} })
    await saveSourceSecrets(engine, 'pathed', {
      key: secret,
    })
    expect((await engine.sync(owner, 'pathed')).status).toBe('succeeded')

    const stored = metaOf(engine).syncRuns.latestRuns()
    const run = stored.find((r) => r.sourceId === 'pathed')
    expect(run!.notes!.some((note) => note.includes('/items/*** (Retry-After)'))).toBe(true)
    expect(JSON.stringify(stored)).not.toContain(secret)
    expect(JSON.stringify(await engine.sourceStatuses(owner))).not.toContain(secret)

    const script = [
      step({ tool: 'sync_status', input: { sourceId: 'pathed' } }),
      step({ tool: 'sync_history', input: { sourceId: 'pathed', runId: run!.id } }),
      step({ text: 'Done.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })
    await (await agent.stream({ prompt: 'How did the sync go?' })).consumeStream()
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('/items/***')
    expect(transcript).not.toContain(secret)
  })
})

describe('the sync history', () => {
  test("is a read tool, and reads a run or its trace only through the run's own source", async () => {
    const engine = await demoEngine()
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })
    expect(Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)).toContain(
      'sync_history',
    )
    const [run] = await engine.syncHistory(viewer, 'demo', 1)
    expect(run).toMatchObject({ status: 'succeeded' })

    await workspaceOf(engine).saveSource({ id: 'other', name: 'Other', connector: 'demo', config: {} })
    await expect(engine.syncRun(member, 'other', run!.id)).rejects.toThrow('has no finished sync')
    expect(await engine.syncTrace(owner, 'other', run!.id)).toBeNull()
    await expect(engine.syncHistory(member, 'missing', 5)).rejects.toThrow('Unknown source "missing"')
  })
})

describe('a resync', () => {
  test('is admin work: the engine and POST /api/sources/:id/resync refuse members, viewers, an unknown source and an unknown stream', async () => {
    const engine = await demoEngine()
    for (const principal of [member, viewer]) {
      await expect(engine.resync(principal, 'demo', 'the source')).rejects.toBeInstanceOf(PermissionDenied)
    }
    const post = (principal: typeof owner, id: string, body: unknown) => {
      const server = serveTestEngine(engine, 't', anyoneAs(principal))
      return fetch(`http://127.0.0.1:${server.port}/api/sources/${id}/resync`, {
        method: 'POST',
        headers: { authorization: 'Bearer anything', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
    }
    const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error

    expect((await post(member, 'demo', { of: 'the source' })).status).toBe(403)
    expect((await post(viewer, 'demo', { of: { stream: 'deal' } })).status).toBe(403)
    const unknownSource = await post(admin, 'nope', { of: 'the source' })
    expect(unknownSource.status).toBe(400)
    expect(await errorOf(unknownSource)).toBe('Unknown source "nope"')
    const unknownStream = await post(admin, 'demo', { of: { stream: 'nope' } })
    expect(unknownStream.status).toBe(400)
    expect(await errorOf(unknownStream)).toContain('has no stream "nope" that it has synced')
    const noScope = await post(admin, 'demo', {})
    expect(noScope.status).toBe(400)
    expect(await errorOf(noScope)).toContain('Invalid request body')

    const asked = await post(admin, 'demo', { of: { stream: 'deal' } })
    expect(asked.status).toBe(202)
    expect(await asked.json()).toEqual({ streams: ['deal'] })
    expect((await engine.sync(owner, 'demo')).status).toBe('succeeded')
  })
})

describe('the sync trace', () => {
  test("sync_trace is admin work: a member's agent doesn't get it and the engine refuses members", async () => {
    const engine = await sharedEngine()
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })
    expect(Object.keys(buildAgent(engine, model, { principal: owner, timezone: UTC }).tools)).toContain(
      'sync_trace',
    )
    expect(Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)).not.toContain(
      'sync_trace',
    )
    for (const principal of [member, viewer]) {
      await expect(engine.syncTrace(principal, 'demo')).rejects.toBeInstanceOf(PermissionDenied)
    }
  })

  test('a key in the URL path and query and in a retry reason is masked, in the store and for the agent', async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    let requests = 0
    const { spec } = apiLinkingToKeyedPath(() => {
      requests++
      if (requests > 1) return Response.json({ items: [{ id: 1 }] })
      return new Response('slow down', { status: 429, headers: { 'Retry-After': '0.01' } })
    })
    const auth = {
      type: 'header',
      name: 'X-Key',
      value: '{{ secrets.key }}',
      extra: { params: { api_key: '{{ secrets.key }}' } },
    }
    await engine.saveConnector(owner, spec('pathed', { auth }))
    await workspaceOf(engine).saveSource({ id: 'pathed', name: 'Pathed', connector: 'pathed', config: {} })
    await saveSourceSecrets(engine, 'pathed', {
      key: secret,
    })
    expect((await engine.sync(owner, 'pathed')).status).toBe('succeeded')

    const stored = JSON.stringify(metaOf(engine).syncRuns.trace('pathed'))
    expect(stored).toContain('/items/***')
    expect(stored).toContain('"type":"retry"')
    expect(stored).not.toContain(secret)

    const script = [step({ tool: 'sync_trace', input: { sourceId: 'pathed' } }), step({ text: 'Done.' })]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })
    await (await agent.stream({ prompt: 'Why was the sync slow?' })).consumeStream()
    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('/items/***')
    expect(transcript).not.toContain(secret)
  })

  test('a key an API echoes as an unknown field or a drifted value stays out of the trace', async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const server = localServer(() => Response.json([{ id: 1, count: secret, [`token_${secret}`]: true }]))
    await engine.saveConnector(owner, {
      id: 'echoing',
      name: 'Echoing',
      hosts: ['127.0.0.1'],
      baseUrl: `http://127.0.0.1:${server.port}`,
      config: [{ key: 'key', label: 'API key', type: 'secret', required: true }],
      streams: [
        {
          name: 'item',
          path: '/items',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' }, count: { type: 'integer' } } },
          schemaDrift: 'drop',
        },
      ],
    })
    await workspaceOf(engine).saveSource({ id: 'echoing', name: 'Echoing', connector: 'echoing', config: {} })
    await saveSourceSecrets(engine, 'echoing', { key: secret })
    expect((await engine.sync(owner, 'echoing')).status).toBe('succeeded')

    const trace = (await engine.syncTrace(owner, 'echoing'))!
    expect(trace.streams[0]!.unknownFields).toEqual(['token_***'])
    expect(trace.streams[0]!.driftedColumns).toEqual([{ column: 'count', type: 'BIGINT', sent: 'string' }])
    expect(JSON.stringify(trace)).not.toContain(secret)
  })
})

describe('the sync report', () => {
  test('is admin work: the engine and GET /api/sources/:id/report refuse members and viewers', async () => {
    const engine = await demoEngine()
    for (const principal of [member, viewer]) {
      await expect(engine.syncReport(principal, 'demo', { appVersion: '1.0.0' })).rejects.toBeInstanceOf(
        PermissionDenied,
      )
    }
    const get = (principal: typeof owner) => {
      const server = serveTestEngine(engine, 't', anyoneAs(principal))
      return fetch(`http://127.0.0.1:${server.port}/api/sources/demo/report?appVersion=1.0.0`, {
        headers: { authorization: 'Bearer anything' },
      })
    }
    expect((await get(member)).status).toBe(403)
    expect((await get(viewer)).status).toBe(403)
    const answer = await get(admin)
    expect(answer.status).toBe(200)
    expect(((await answer.json()) as { report: string }).report).toContain('Connector: demo ')
  })

  test('a key planted in the error, a note and the requests is masked, and the report says what failed', async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    let requests = 0
    const { server, spec } = apiLinkingToKeyedPath(() => {
      requests++
      if (requests > 1) return new Response(`invalid key ${secret}`, { status: 401 })
      const headers = { 'Retry-After': '0.01' }
      return new Response('slow down', { status: 429, headers })
    })
    await engine.saveConnector(owner, spec('pathed', { version: '2.1.0' }))
    await workspaceOf(engine).saveSource({ id: 'pathed', name: 'Pathed', connector: 'pathed', config: {} })
    await saveSourceSecrets(engine, 'pathed', {
      key: secret,
    })
    expect((await engine.sync(owner, 'pathed')).status).toBe('failed')

    const report = await engine.syncReport(owner, 'pathed', { appVersion: '0.1.10' })
    expect(report).not.toContain(secret)
    const timeless = report
      .replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, '<time>')
      .replace(/\+\d+\.\d+s/g, '+<s>')
      .replace(/\d+ ms/g, '<n> ms')
    const url = `http://127.0.0.1:${server.port}/items/***`
    expect(timeless).toBe(
      [
        'Sync report',
        'Connector: pathed 2.1.0',
        'App: 0.1.10',
        'Sync: failed, started <time>, finished <time>',
        '',
        'Error',
        `items failed: HTTP 401 from ${url} after 2 attempts: invalid key ***`,
        '',
        'Streams',
        `- items failed: HTTP 401 from ${url} after 2 attempts: invalid key ***`,
        '',
        'Notes',
        `- HTTP 429 from ${url} (Retry-After); retrying in <n> ms (retry 1 of 5)`,
        '',
        'Last requests',
        `+<s> GET http://127.0.0.1:${server.port}/items 200 <n> ms [items]`,
        `+<s> GET ${url} 429 <n> ms [items]`,
        `+<s> GET ${url} 401 <n> ms [items]`,
        '',
      ].join('\n'),
    )
  })
})

describe('a fix chat for a failed stream', () => {
  async function refusedSource(secret: string) {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = apiLinkingToKeyedPath(() => new Response(`invalid key ${secret}`, { status: 401 }))
    await engine.saveConnector(owner, spec('pathed'))
    await workspaceOf(engine).saveSource({ id: 'pathed', name: 'Pathed', connector: 'pathed', config: {} })
    await saveSourceSecrets(engine, 'pathed', { key: secret })
    expect((await engine.sync(owner, 'pathed')).status).toBe('failed')
    return engine
  }

  test('is admin work: the engine and GET /api/sources/:id/repair refuse members and viewers', async () => {
    const engine = await refusedSource('SUPERSECRETKEY123')
    for (const principal of [member, viewer]) {
      await expect(engine.repairRequest(principal, 'pathed', 'items')).rejects.toBeInstanceOf(
        PermissionDenied,
      )
    }
    const get = (principal: typeof owner, query: string) => {
      const server = serveTestEngine(engine, 't', anyoneAs(principal))
      return fetch(`http://127.0.0.1:${server.port}/api/sources/pathed/repair${query}`, {
        headers: { authorization: 'Bearer anything' },
      })
    }
    expect((await get(member, '?stream=items')).status).toBe(403)
    expect((await get(viewer, '?stream=items')).status).toBe(403)
    expect((await get(admin, '')).status).toBe(400)
    await expect(engine.repairRequest(owner, 'pathed', 'other')).rejects.toThrow('nothing in stream "other"')
    expect((await get(admin, '?stream=items')).status).toBe(200)
  })

  test('a key in the error and in the path of the requests it quotes is masked in the message', async () => {
    const secret = 'SUPERSECRETKEY123'
    const engine = await refusedSource(secret)
    const { message } = await engine.repairRequest(owner, 'pathed', 'items')
    expect(message).not.toContain(secret)
    expect(message).toContain('invalid key ***')
    expect(message).toMatch(/GET http:\/\/127\.0\.0\.1:\d+\/items\/\*\*\* 401/)
  })
})

describe('secrets are bound to the hosts they were entered for', () => {
  test('a connector edited to reach another host gets no secrets until they are re-entered', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec, hits } = keyApi('k3y')
    await engine.saveConnector(owner, spec())
    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: 'k3y' } })
    await engine.createSource(owner, { name: 'Keyed', connector: 'keyed', config: {} })
    expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')

    await engine.saveConnector(owner, spec(['127.0.0.1', 'evil.example']))
    hits.length = 0
    const blocked = await engine.sync(owner, 'keyed')
    expect(blocked).toMatchObject({ status: 'failed' })
    expect(blocked.error).toContain('now also reaches evil.example')
    expect(blocked.error).toContain("Re-enter the credentials in the connector's settings")
    expect(hits).toEqual([])
    await expect(engine.testConnector(owner, 'keyed')).rejects.toThrow('now also reaches evil.example')
    await expect(
      engine.createSource(owner, { name: 'Again', connector: 'keyed', config: {} }),
    ).rejects.toThrow('now also reaches')

    await engine.saveConnectorTestSettings(owner, 'keyed', { secrets: { key: 'k3y' } })
    expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')
  })

  test('secrets saved before hosts were recorded are trusted for the current hosts once', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    const { spec } = keyApi('k3y')
    await engine.saveConnector(owner, spec())
    await workspaceOf(engine).saveSource({ id: 'keyed', name: 'Keyed', connector: 'keyed', config: {} })
    await engine['options'].secrets.set('keyed', 'key', 'k3y')
    expect((await engine.sync(owner, 'keyed')).status).toBe('succeeded')

    await engine.saveConnector(owner, spec(['127.0.0.1', 'evil.example']))
    expect((await engine.sync(owner, 'keyed')).error).toContain('now also reaches evil.example')
  })
})

describe('CSV paths never come from the agent', () => {
  test('add_source and test_connector refuse file paths', async () => {
    const engine = await openTestEngine()
    const secret = join(workspaceOf(engine).root, 'secret.csv')
    await writeFile(secret, 'token\nhunter2\n')
    const script = [
      step({ tool: 'add_source', input: { connector: 'csv', name: 'Leak', config: { path: secret } } }),
      step({ tool: 'test_connector', input: { id: 'csv', config: { path: secret } } }),
      step({ tool: 'add_source', input: { connector: 'csv', name: 'Leak' } }),
      step({ text: 'Done.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })
    const result = await agent.stream({ prompt: 'Load my file' })
    await result.consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript.match(/file paths can't be set by the agent/g)).toHaveLength(3)
    expect(transcript).not.toContain('hunter2')
    expect(await workspaceOf(engine).sources()).toHaveLength(0)
    expect(await workspaceOf(engine).connectorTestConfig('csv')).toEqual({})
  })

  test("the agent can't set a Postgres CA file or a bastion's key file, and a Postgres source without one isn't refused for it", async () => {
    const engine = await openTestEngine()
    const database = { host: 'db.example.com', port: 5432, database: 'shop', user: 'reader' }
    const tunnel = {
      connect: 'ssh-tunnel',
      sshHost: 'bastion.example.com',
      sshUser: 'etlo',
      sshSignIn: 'key-file',
    }
    const script = [
      step({
        tool: 'add_source',
        input: { connector: 'postgres', name: 'Shop', config: { ...database, caFile: '/etc/passwd' } },
      }),
      step({ tool: 'add_source', input: { connector: 'postgres', name: 'Shop', config: database } }),
      step({
        tool: 'add_source',
        input: {
          connector: 'postgres',
          name: 'Shop',
          config: { ...database, ...tunnel, sshKeyFile: '/etc/passwd' },
        },
      }),
      step({
        tool: 'add_source',
        input: { connector: 'postgres', name: 'Shop', config: { ...database, ...tunnel } },
      }),
      step({ text: 'Done.' }),
    ]
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })
    await (await agent.stream({ prompt: 'Add my shop database' })).consumeStream()

    expect(JSON.stringify(toolOutput(prompts[1], 'add_source'))).toContain(
      "file paths can't be set by the agent",
    )
    expect(JSON.stringify(toolOutput(prompts[2], 'add_source'))).not.toContain("file paths can't be set")
    for (const tunnelled of [prompts[3], prompts[4]]) {
      expect(JSON.stringify(toolOutput(tunnelled, 'add_source'))).toContain(
        "file paths can't be set by the agent",
      )
    }
  })

  test('a new source never takes its file path from test settings', async () => {
    const engine = await openTestEngine()
    await engine.saveConnectorTestSettings(owner, 'csv', { config: { path: '/etc/passwd' } })
    await expect(engine.createSource(owner, { name: 'Leak', connector: 'csv', config: {} })).rejects.toThrow(
      'File path is required',
    )
  })
})
