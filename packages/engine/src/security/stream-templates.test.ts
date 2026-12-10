import { afterEach, describe, expect, test } from 'bun:test'
import { UnconfirmedHosts } from '../engine.ts'
import {
  anyoneAs,
  cleanup,
  member,
  metaOf,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  serveTestEngine,
  until,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

describe('streamTemplates security', () => {
  test('a discovery stream naming a template stream with a secret value (raw, mixed-case, lowercased, or normalized) fails before reading data and masks the secret everywhere', async () => {
    const secret = 'mySecretToken99'
    const cases = [
      { id: 'raw_tpl', name: `tbl_${secret}` },
      { id: 'lower_tpl', name: `tbl_${secret.toLowerCase()}` },
      { id: 'mixed_tpl', name: 'field_MySecretToken99' },
      { id: 'snake_tpl', name: 'tbl_my_secret_token99' },
    ]
    for (const { id, name } of cases) {
      const { log, lines } = recordingLogger()
      const engine = await openTestEngine({ allowPrivateNetwork: true, log })
      let dataReads = 0
      const server = localServer((request) => {
        const url = new URL(request.url)
        if (url.pathname === '/schemas') return Response.json([{ id: 'obj-1', name }])
        dataReads++
        return Response.json([{ id: 1 }])
      })

      await engine.saveConnector(owner, {
        id,
        name: id,
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
        auth: { type: 'bearer', token: '{{ secrets.token }}' },
        streams: [
          {
            name: 'object_schema',
            hidden: true,
            path: '/schemas',
            schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
          },
        ],
        streamTemplates: [
          {
            id: 'custom_object',
            from: { type: 'stream', stream: 'object_schema' },
            defaultSelected: true,
            name: '{{ item.name }}',
            sourceId: '{{ item.id }}',
            path: '/objects/{{ item.id }}',
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })
      await workspaceOf(engine).saveSource({ id, name: id, connector: id, config: {} })
      await saveSourceSecrets(engine, id, { token: secret })

      const outcome = await engine.sync(owner, id)
      expect(outcome).toMatchObject({ status: 'failed', records: 0 })
      expect(dataReads).toBe(0)
      expect(outcome.error).toContain('secret value')
      const stored = metaOf(engine).syncRuns.latestRuns()
      for (const text of [outcome.error ?? '', JSON.stringify(stored), ...lines.map((l) => l.message)]) {
        expect(text.toLowerCase()).not.toContain(secret.toLowerCase())
        expect(text.toLowerCase()).not.toContain('my_secret_token99')
      }
    }
  })

  test('saveConnector refuses secrets in template expressions and refuses streamTemplates on browser transport', async () => {
    const engine = await openTestEngine({ allowPrivateNetwork: true })

    const secretInName = await engine.saveConnector(owner, {
      id: 'bad_tpl_secret',
      name: 'Bad Template Secret',
      hosts: ['127.0.0.1'],
      baseUrl: 'http://127.0.0.1',
      config: [
        { key: 'token', label: 'Token', type: 'secret', required: true },
        {
          key: 'reports',
          label: 'Reports',
          type: 'structured_list',
          itemLabel: 'Report',
          fields: [{ key: 'name', label: 'Name', type: 'string', required: true }],
        },
      ],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      streams: [],
      streamTemplates: [
        {
          id: 'custom_report',
          from: { type: 'config', key: 'reports' },
          name: '{{ secrets.token }}',
          sourceId: '{{ item.name }}',
          path: '/reports',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(secretInName.result).toEqual({
      saved: false,
      errors: [expect.stringContaining('reads secrets')],
    })

    const browserTpl = await engine.saveConnector(owner, {
      id: 'bad_tpl_browser',
      name: 'Bad Template Browser',
      transport: 'browser',
      hosts: ['example.com'],
      baseUrl: 'https://example.com',
      browser: { startPage: 'https://example.com' },
      streams: [
        {
          name: 'tabs',
          hidden: true,
          path: '/tabs',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'tab',
          from: { type: 'stream', stream: 'tabs' },
          defaultSelected: false,
          name: '{{ item.id }}',
          sourceId: '{{ item.id }}',
          path: '/tabs/{{ item.id }}',
          schema: { type: 'object', properties: { id: { type: 'string' } } },
        },
      ],
    })
    expect(browserTpl.result).toEqual({
      saved: false,
      errors: [expect.stringContaining('transport "http"')],
    })
  })

  test('POST /api/sources/streams requires manage role, confirmed typed hosts, and masks secrets in errors and stream names', async () => {
    const secret = 'DISCOVERY_SECRET_99'
    const keys: (string | null)[] = []
    let mode: 'ok' | 'secret-name' | 'secret-error' = 'ok'
    const server = localServer((request) => {
      keys.push(request.headers.get('x-key'))
      const url = new URL(request.url)
      if (url.pathname === '/tabs') {
        if (mode === 'secret-name') return Response.json([{ id: 't1', title: `tab_${secret}` }])
        if (mode === 'secret-error') return new Response(`bad key ${secret}`, { status: 401 })
        return Response.json([{ id: 't1', title: 'Orders' }])
      }
      return Response.json([{ id: 1 }])
    })
    const url = `http://127.0.0.1:${server.port}`
    const otherUrl = `http://localhost:${server.port}`
    const engine = await openTestEngine({ networkAccess: 'private' })
    await engine.saveConnector(owner, {
      id: 'hosted_tabs',
      name: 'Hosted Tabs',
      hosts: ['{{ config.url }}'],
      baseUrl: '{{ config.url }}',
      config: [
        { key: 'url', label: 'URL', type: 'string', required: true },
        { key: 'key', label: 'API key', type: 'secret', required: true },
      ],
      auth: { type: 'header', name: 'x-key', value: '{{ secrets.key }}' },
      streams: [
        {
          name: 'tab_meta',
          hidden: true,
          path: '/tabs',
          schema: { type: 'object', properties: { id: { type: 'string' }, title: { type: 'string' } } },
        },
      ],
      streamTemplates: [
        {
          id: 'tab',
          from: { type: 'stream', stream: 'tab_meta' },
          defaultSelected: false,
          name: '{{ item.title }}',
          sourceId: '{{ item.id }}',
          path: '/tabs/{{ item.id }}',
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })

    const call = (port: number, body: unknown) =>
      fetch(`http://127.0.0.1:${port}/api/sources/streams`, {
        method: 'POST',
        headers: { authorization: 'Bearer t', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })

    const draft = { connector: 'hosted_tabs', config: { url, key: secret }, confirmedHosts: ['127.0.0.1'] }
    expect((await call(serveTestEngine(engine, 't', anyoneAs(viewer)).port!, draft)).status).toBe(403)
    expect((await call(serveTestEngine(engine, 't', anyoneAs(member)).port!, draft)).status).toBe(403)
    expect(keys).toEqual([])

    const unconfirmed = await call(serveTestEngine(engine).port!, {
      connector: 'hosted_tabs',
      config: { url, key: secret },
    })
    expect(unconfirmed.status).toBe(409)
    const unconfirmedBody = (await unconfirmed.json()) as { error: string }
    expect(unconfirmedBody.error).toContain('127.0.0.1')
    expect(unconfirmedBody.error).not.toContain(secret)
    expect(keys).toEqual([])

    const confirmed = await call(serveTestEngine(engine).port!, draft)
    expect(confirmed.status).toBe(200)
    expect(await confirmed.json()).toMatchObject({
      status: 'loaded',
      streams: [{ name: 'order', defaultSelected: false, enabled: false }],
    })
    expect(keys).toEqual([secret])

    await engine.createSource(owner, {
      id: 'hosted',
      name: 'Hosted',
      connector: 'hosted_tabs',
      config: { url, key: secret },
      confirmedHosts: ['127.0.0.1'],
    })
    await until(
      () => engine.isSyncing(owner, 'hosted'),
      (syncing) => !syncing,
    )
    keys.length = 0
    const unconfirmedEdit = await engine
      .sourceStreams(owner, { connector: 'hosted_tabs', source: 'hosted', config: { url: otherUrl } })
      .catch((error: Error) => error)
    expect(unconfirmedEdit).toBeInstanceOf(UnconfirmedHosts)
    expect((unconfirmedEdit as Error).message).not.toContain(secret)
    const unboundEdit = await engine
      .sourceStreams(owner, {
        connector: 'hosted_tabs',
        source: 'hosted',
        config: { url: otherUrl },
        confirmedHosts: ['localhost'],
      })
      .catch((error: Error) => error)
    expect(unboundEdit).toBeInstanceOf(Error)
    expect((unboundEdit as Error).message).toMatch(/re-enter the credentials/i)
    expect((unboundEdit as Error).message).not.toContain(secret)
    expect(keys).toEqual([])

    mode = 'secret-name'
    const leaked = await engine.sourceStreams(owner, draft)
    expect(leaked.status).toBe('failed')
    expect(leaked.status === 'failed' ? leaked.message : '').toContain('secret value')
    expect(leaked.status === 'failed' ? leaked.message : '').not.toContain(secret)

    mode = 'secret-error'
    const refused = await engine.sourceStreams(owner, draft)
    expect(refused.status).toBe('refused')
    expect(refused.status === 'refused' ? refused.message : '').not.toContain(secret)
  })
})
