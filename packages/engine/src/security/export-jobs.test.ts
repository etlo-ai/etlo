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

interface Heard {
  method: string
  host: string
  path: string
  authorization: string | null
  header: string | null
}

function apiAndFileHost(answer: (url: URL, request: Request) => Response) {
  const heard: Heard[] = []
  const fetch = (request: Request) => {
    const url = new URL(request.url)
    heard.push({
      method: request.method,
      host: url.hostname,
      path: url.pathname,
      authorization: request.headers.get('authorization'),
      header: request.headers.get('x-account'),
    })
    return answer(url, request)
  }
  const api = localServer(fetch)
  const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
  onCleanup(() => other.stop(true))
  return { heard, port: api.port! }
}

interface ExportSyncOptions {
  id?: string
  port: number
  hosts: string[]
  stream: Record<string, unknown>
  secret?: string
}

async function syncExport({
  id = 'export_sec',
  port,
  hosts,
  stream,
  secret = 'tok-export-secret-9',
}: ExportSyncOptions) {
  const { log, lines } = recordingLogger()
  const engine = await openTestEngine({ allowPrivateNetwork: true, log })
  await engine.saveConnector(owner, {
    id,
    name: 'Export Security',
    hosts,
    baseUrl: `http://127.0.0.1:${port}`,
    config: [{ key: 'token', label: 'Token', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.token }}' },
    headers: { 'x-account': 'acme' },
    streams: [
      {
        name: 'report',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'integer' } } },
        ...stream,
      },
    ],
  })
  await workspaceOf(engine).saveSource({
    id,
    name: 'Export Security',
    connector: id,
    config: {},
  })
  await saveSourceSecrets(engine, id, { token: secret })
  const outcome = await engine.sync(owner, id)
  const texts = [
    outcome.error ?? '',
    JSON.stringify(await engine.syncHistory(owner, id, 10)),
    JSON.stringify(metaOf(engine).syncRuns.trace(id)),
    JSON.stringify(await streamRecordsOf(engine).of(id)),
    ...lines.map((line) => line.message),
  ]
  return { engine, outcome, texts, lines }
}

const baseExport = {
  create: { path: '/v1/exports' },
  poll: { path: '/v1/exports/{{ job.id }}' },
  status: 'status',
  done: 'DONE',
  interval: 'PT0.005S',
}

describe('export job download host, redirect, and header boundaries', () => {
  test('enforces declared hosts on export download URLs and redirects, stripping auth and spec headers off-origin', async () => {
    let mode: 'direct' | 'redirect' = 'direct'
    const server = apiAndFileHost((url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: 'j1', status: 'PENDING' })
      if (url.pathname === '/v1/exports/j1') {
        const target =
          mode === 'direct'
            ? `http://localhost:${server.port}/files/report.jsonl`
            : `http://127.0.0.1:${server.port}/files/redirect.jsonl`
        return Response.json({ id: 'j1', status: 'DONE', downloadUrl: target })
      }
      if (url.pathname === '/files/redirect.jsonl') {
        return Response.redirect(`http://localhost:${server.port}/files/moved.jsonl`, 302)
      }
      return new Response('{"id": 1}\n{"id": 2}\n')
    })

    const stream = {
      export: baseExport,
      file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
    }

    const refusedDirect = await syncExport({ port: server.port, hosts: ['127.0.0.1'], stream })
    expect(refusedDirect.outcome.status).toBe('failed')
    expect(refusedDirect.outcome.error).toContain('tried to reach localhost')
    expect(server.heard.some((r) => r.host === 'localhost')).toBe(false)

    server.heard.length = 0
    const allowedDirect = await syncExport({ port: server.port, hosts: ['127.0.0.1', 'localhost'], stream })
    expect(allowedDirect.outcome.status).toBe('succeeded')
    expect(
      await duckdbOf(allowedDirect.engine).rows('select id::int as id from export_sec.report order by id'),
    ).toEqual([{ id: 1 }, { id: 2 }])
    expect(server.heard).toEqual([
      {
        method: 'POST',
        host: '127.0.0.1',
        path: '/v1/exports',
        authorization: 'Bearer tok-export-secret-9',
        header: 'acme',
      },
      {
        method: 'GET',
        host: '127.0.0.1',
        path: '/v1/exports/j1',
        authorization: 'Bearer tok-export-secret-9',
        header: 'acme',
      },
      { method: 'GET', host: 'localhost', path: '/files/report.jsonl', authorization: null, header: null },
    ])

    mode = 'redirect'
    server.heard.length = 0
    const refusedRedirect = await syncExport({ port: server.port, hosts: ['127.0.0.1'], stream })
    expect(refusedRedirect.outcome.status).toBe('failed')
    expect(refusedRedirect.outcome.error).toContain('tried to reach localhost')

    server.heard.length = 0
    const allowedRedirect = await syncExport({
      port: server.port,
      hosts: ['127.0.0.1', 'localhost'],
      stream,
    })
    expect(allowedRedirect.outcome.status).toBe('succeeded')
    expect(server.heard.at(-1)).toEqual({
      method: 'GET',
      host: 'localhost',
      path: '/files/moved.jsonl',
      authorization: null,
      header: null,
    })
  })

  test('strips off-origin auth and headers on one-shot 401/403 URL refresh and enforces hosts on refreshed URLs', async () => {
    let polls = 0
    let refreshHost: 'localhost' | 'undeclared' = 'localhost'
    const server = apiAndFileHost((url) => {
      if (url.pathname === '/v1/exports') return Response.json({ id: 'j2', status: 'PENDING' })
      if (url.pathname === '/v1/exports/j2') {
        polls++
        if (polls === 1) {
          return Response.json({
            id: 'j2',
            status: 'DONE',
            downloadUrl: `http://localhost:${server.port}/files/j2.jsonl?X-Amz-Signature=sig-expired-111`,
          })
        }
        const host = refreshHost === 'localhost' ? 'localhost' : 'evil.example.test'
        return Response.json({
          id: 'j2',
          status: 'DONE',
          downloadUrl: `http://${host}:${server.port}/files/j2.jsonl?X-Amz-Signature=sig-fresh-222`,
        })
      }
      if (url.searchParams.get('X-Amz-Signature') === 'sig-expired-111') {
        return new Response('Expired', { status: 403 })
      }
      return new Response('{"id": 9}\n')
    })

    const stream = {
      export: baseExport,
      file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
    }

    const refreshed = await syncExport({ port: server.port, hosts: ['127.0.0.1', 'localhost'], stream })
    expect(refreshed.outcome.status).toBe('succeeded')
    expect(server.heard).toEqual([
      {
        method: 'POST',
        host: '127.0.0.1',
        path: '/v1/exports',
        authorization: 'Bearer tok-export-secret-9',
        header: 'acme',
      },
      {
        method: 'GET',
        host: '127.0.0.1',
        path: '/v1/exports/j2',
        authorization: 'Bearer tok-export-secret-9',
        header: 'acme',
      },
      { method: 'GET', host: 'localhost', path: '/files/j2.jsonl', authorization: null, header: null },
      {
        method: 'GET',
        host: '127.0.0.1',
        path: '/v1/exports/j2',
        authorization: 'Bearer tok-export-secret-9',
        header: 'acme',
      },
      { method: 'GET', host: 'localhost', path: '/files/j2.jsonl', authorization: null, header: null },
    ])
    for (const text of refreshed.texts) {
      expect(text).not.toContain('sig-expired-111')
      expect(text).not.toContain('sig-fresh-222')
      expect(text).not.toContain('tok-export-secret-9')
    }

    polls = 0
    refreshHost = 'undeclared'
    const refusedRefresh = await syncExport({ port: server.port, hosts: ['127.0.0.1', 'localhost'], stream })
    expect(refusedRefresh.outcome.status).toBe('failed')
    expect(refusedRefresh.outcome.error).toContain('tried to reach evil.example.test')
    for (const text of refusedRefresh.texts) {
      expect(text).not.toContain('sig-expired-111')
      expect(text).not.toContain('sig-fresh-222')
    }
  })
})

describe('export job error redaction and presigned URL query stripping', () => {
  const SECRET = 'tok-export-secret-9'
  const SIG_ERR = 'sig-error-aaa111'
  const SIG_STATUS = 'sig-status-bbb222'
  const SIG_TIMEOUT = 'sig-timeout-ccc333'

  test('redacts secrets and strips presigned URL query strings from export.error and export.status failures', async () => {
    const failedStatus = `FAILED at https://s3.example.test/job.csv?X-Amz-Signature=${SIG_STATUS}&tok=${SECRET}`
    const server = localServer((request) => {
      const url = new URL(request.url)
      if (url.pathname === '/v1/exports') return Response.json({ id: 'j-fail', status: 'PENDING' })
      return Response.json({
        id: 'j-fail',
        status: failedStatus,
        reason: `Download failed for https://s3.example.test/out.csv?X-Amz-Signature=${SIG_ERR} with ${SECRET}`,
      })
    })

    const { outcome, texts } = await syncExport({
      port: server.port!,
      hosts: ['127.0.0.1'],
      secret: SECRET,
      stream: {
        export: {
          ...baseExport,
          failed: failedStatus,
          error: 'reason',
        },
        file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
      },
    })

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('https://s3.example.test/job.csv')
    expect(outcome.error).toContain('https://s3.example.test/out.csv')
    for (const text of texts) {
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain(SIG_ERR)
      expect(text).not.toContain(SIG_STATUS)
    }
  })

  test('redacts secrets and strips presigned URL query strings from export timeout errors', async () => {
    const pendingStatus = `PENDING https://s3.example.test/pending.csv?X-Amz-Signature=${SIG_TIMEOUT}&key=${SECRET}`
    const server = localServer(() => Response.json({ id: 'j-slow', status: pendingStatus }))

    const { outcome, texts } = await syncExport({
      port: server.port!,
      hosts: ['127.0.0.1'],
      secret: SECRET,
      stream: {
        export: {
          ...baseExport,
          interval: 'PT0.005S',
          timeout: 'PT0.015S',
        },
        file: { format: 'jsonl', url: '{{ export.downloadUrl }}' },
      },
    })

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('timed out')
    expect(outcome.error).toContain('https://s3.example.test/pending.csv')
    for (const text of texts) {
      expect(text).not.toContain(SECRET)
      expect(text).not.toContain(SIG_TIMEOUT)
    }
  })
})
