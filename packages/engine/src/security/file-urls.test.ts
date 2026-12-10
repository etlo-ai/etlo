import { afterEach, describe, expect, test } from 'bun:test'
import {
  cleanup,
  duckdbOf,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  streamRecordsOf,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

describe('multi-file downloads (file.urls) network and secret boundaries', () => {
  interface Heard {
    host: string
    path: string
    authorization: string | null
    header: string | null
  }

  function apiAndFileHost(answer: (url: URL) => Response) {
    const heard: Heard[] = []
    const fetch = (request: Request) => {
      const url = new URL(request.url)
      const headers = request.headers
      heard.push({
        host: url.hostname,
        path: url.pathname,
        authorization: headers.get('authorization'),
        header: headers.get('x-account'),
      })
      return answer(url)
    }
    const api = localServer(fetch)
    const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
    onCleanup(() => other.stop(true))
    return { heard, port: api.port! }
  }

  async function syncFiles(port: number, hosts: string[], urls: string[]) {
    const engine = await openTestEngine({ allowPrivateNetwork: true })
    await engine.saveConnector(owner, {
      id: 'bulk_multi',
      name: 'Bulk Multi',
      hosts,
      baseUrl: `http://127.0.0.1:${port}`,
      config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
      auth: { type: 'bearer', token: '{{ secrets.token }}' },
      headers: { 'x-account': 'acme' },
      streams: [
        {
          name: 'card',
          path: '/exports/cards',
          params: { targets: urls.join(',') },
          file: { format: 'jsonl', urls: '{{ response.files }}' },
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'integer' } } },
        },
      ],
    })
    await workspaceOf(engine).saveSource({
      id: 'bulk_multi',
      name: 'Bulk Multi',
      connector: 'bulk_multi',
      config: {},
    })
    await saveSourceSecrets(engine, 'bulk_multi', { token: 'tok-multi-1' })
    const outcome = await engine.sync(owner, 'bulk_multi')
    return { engine, outcome }
  }

  const bulkApi = (url: URL, file: (url: URL) => Response) => {
    if (url.pathname !== '/exports/cards') return file(url)
    const targets = (url.searchParams.get('targets') ?? '').split(',').filter(Boolean)
    return Response.json({ files: targets })
  }

  test('streams URLs across base and declared off-origin hosts, stripping auth and spec headers off-origin', async () => {
    const { heard, port } = apiAndFileHost((url) =>
      bulkApi(
        url,
        (file) => new Response(file.pathname.includes('part-1') ? '{"id": 1}\n' : '{"id": 2}\n{"id": 3}\n'),
      ),
    )

    const { engine, outcome } = await syncFiles(
      port,
      ['127.0.0.1', 'localhost'],
      [`http://127.0.0.1:${port}/files/part-1.jsonl`, `http://localhost:${port}/files/part-2.jsonl`],
    )

    expect(outcome.status).toBe('succeeded')
    expect(await duckdbOf(engine).rows('select id::int as id from bulk_multi.card order by id')).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ])
    expect(heard).toEqual([
      { host: '127.0.0.1', path: '/exports/cards', authorization: 'Bearer tok-multi-1', header: 'acme' },
      { host: '127.0.0.1', path: '/files/part-1.jsonl', authorization: 'Bearer tok-multi-1', header: 'acme' },
      { host: 'localhost', path: '/files/part-2.jsonl', authorization: null, header: null },
    ])
  })

  test('refuses any URL in file.urls whose host is not declared', async () => {
    const { heard, port } = apiAndFileHost((url) => bulkApi(url, () => new Response('{"id": 1}\n')))

    const { outcome } = await syncFiles(
      port,
      ['127.0.0.1'],
      [`http://127.0.0.1:${port}/files/part-1.jsonl`, `http://localhost:${port}/files/part-2.jsonl`],
    )

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain(
      'Connector "bulk_multi" tried to reach localhost, which isn\'t in its hosts (127.0.0.1)',
    )
    expect(heard.map((r) => `${r.host}${r.path}`)).toEqual([
      '127.0.0.1/exports/cards',
      '127.0.0.1/files/part-1.jsonl',
    ])
  })

  test('refuses a redirect off declared hosts and strips auth on a redirect to a declared off-origin host', async () => {
    const redirected = apiAndFileHost((url) =>
      bulkApi(url, (file) => {
        if (file.pathname === '/files/part-1.jsonl') return new Response('{"id": 1}\n')
        if (file.hostname === '127.0.0.1') {
          return Response.redirect(`http://localhost:${redirected.port}/files/moved.jsonl`, 302)
        }
        return new Response('{"id": 2}\n')
      }),
    )

    const allowed = await syncFiles(
      redirected.port,
      ['127.0.0.1', 'localhost'],
      [
        `http://127.0.0.1:${redirected.port}/files/part-1.jsonl`,
        `http://127.0.0.1:${redirected.port}/files/part-2.jsonl`,
      ],
    )
    expect(allowed.outcome.status).toBe('succeeded')
    expect(redirected.heard).toEqual([
      { host: '127.0.0.1', path: '/exports/cards', authorization: 'Bearer tok-multi-1', header: 'acme' },
      { host: '127.0.0.1', path: '/files/part-1.jsonl', authorization: 'Bearer tok-multi-1', header: 'acme' },
      { host: '127.0.0.1', path: '/files/part-2.jsonl', authorization: 'Bearer tok-multi-1', header: 'acme' },
      { host: 'localhost', path: '/files/moved.jsonl', authorization: null, header: null },
    ])

    const refused = await syncFiles(
      redirected.port,
      ['127.0.0.1'],
      [
        `http://127.0.0.1:${redirected.port}/files/part-1.jsonl`,
        `http://127.0.0.1:${redirected.port}/files/part-2.jsonl`,
      ],
    )
    expect(refused.outcome.status).toBe('failed')
    expect(refused.outcome.error).toContain('Connector "bulk_multi" tried to reach localhost')
  })

  test('redacts pre-signed query strings from traces, logs and errors across all URLs', async () => {
    const SIG_1 = 'X-Amz-Signature=sig-part1-aaa111'
    const SIG_2 = 'X-Amz-Signature=sig-part2-bbb222'

    async function syncSigned(file: (url: URL) => Response) {
      const { log, lines } = recordingLogger()
      const engine = await openTestEngine({ allowPrivateNetwork: true, log })
      const server = localServer((request) => {
        const url = new URL(request.url)
        if (url.pathname !== '/exports/cards') return file(url)
        return Response.json({
          files: [
            `${url.origin}/files/part-1.jsonl?${SIG_1}&X-Amz-Expires=60`,
            `${url.origin}/files/part-2.jsonl?${SIG_2}&X-Amz-Expires=60`,
          ],
        })
      })
      await engine.saveConnector(owner, {
        id: 'signed_multi',
        name: 'Signed Multi',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'card',
            path: '/exports/cards',
            file: { format: 'jsonl', urls: '{{ response.files }}' },
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      })
      await workspaceOf(engine).saveSource({
        id: 'signed_multi',
        name: 'Signed Multi',
        connector: 'signed_multi',
        config: {},
      })
      const outcome = await engine.sync(owner, 'signed_multi')
      const texts = [
        outcome.error ?? '',
        JSON.stringify(await engine.syncHistory(owner, 'signed_multi', 10)),
        JSON.stringify(metaOf(engine).syncRuns.trace('signed_multi')),
        JSON.stringify(await streamRecordsOf(engine).of('signed_multi')),
        ...lines.map((line) => line.message),
      ]
      return { outcome, texts, lines }
    }

    const ok = await syncSigned(
      (url) => new Response(url.pathname.includes('part-1') ? '{"id": 1}\n' : '{"id": 2}\n'),
    )
    expect(ok.outcome.status).toBe('succeeded')
    expect(ok.lines.map((line) => line.message)).toContainEqual(
      expect.stringMatching(/GET http:.*\/files\/part-1\.jsonl 200/),
    )
    expect(ok.lines.map((line) => line.message)).toContainEqual(
      expect.stringMatching(/GET http:.*\/files\/part-2\.jsonl 200/),
    )

    const refusedSecond = await syncSigned((url) =>
      url.pathname.includes('part-1')
        ? new Response('{"id": 1}\n')
        : new Response(`<Error>AccessDenied for ${url.href}</Error>`, { status: 403 }),
    )
    expect(refusedSecond.outcome.status).toBe('failed')
    expect(refusedSecond.outcome.error).toContain('/files/part-2.jsonl')

    for (const text of [...ok.texts, ...refusedSecond.texts]) {
      expect(text).not.toContain('sig-part1-aaa111')
      expect(text).not.toContain('sig-part2-bbb222')
    }
  })
})
