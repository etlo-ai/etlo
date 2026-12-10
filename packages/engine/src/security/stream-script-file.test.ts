import type { ArchiveLimits } from '@etlo/connector-sdk'
import { connectorFromSpec, parseConnectorSpec } from '@etlo/connector-sdk/declarative'
import { afterEach, describe, expect, test } from 'bun:test'
import { readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { crc32, deflateRawSync } from 'node:zlib'
import {
  cleanup,
  connectorContext,
  duckdbOf,
  metaOf,
  onCleanup,
  openTestEngine,
  owner,
  recordingLogger,
  saveSourceSecrets,
  streamRecordsOf,
  testStreamSync,
  workspaceOf,
} from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

interface ZipEntryFixture {
  name: string
  data: Uint8Array | string
  method?: 'stored' | 'deflate'
  overrideUncompressedSize?: number
}

function buildZip(entries: ZipEntryFixture[]): Uint8Array {
  const localParts: Uint8Array[] = []
  const centralParts: Uint8Array[] = []
  const encoder = new TextEncoder()
  let offset = 0
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name)
    const raw = typeof entry.data === 'string' ? encoder.encode(entry.data) : entry.data
    const method = entry.method === 'stored' ? 0 : 8
    const compressed = method === 0 ? raw : new Uint8Array(deflateRawSync(raw))
    const crc = crc32(raw)
    const uncompSize = entry.overrideUncompressedSize ?? raw.length

    const lfh = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(lfh.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, method, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, compressed.length, true)
    lv.setUint32(22, uncompSize, true)
    lv.setUint16(26, nameBytes.length, true)
    lfh.set(nameBytes, 30)
    localParts.push(lfh, compressed)

    const cdh = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cdh.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, method, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, compressed.length, true)
    cv.setUint32(24, uncompSize, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, offset, true)
    cdh.set(nameBytes, 46)
    centralParts.push(cdh)
    offset += lfh.length + compressed.length
  }
  const cdSize = centralParts.reduce((sum, part) => sum + part.length, 0)
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, offset, true)
  const all = [...localParts, ...centralParts, eocd]
  const out = new Uint8Array(all.reduce((sum, part) => sum + part.length, 0))
  let pos = 0
  for (const part of all) {
    out.set(part, pos)
    pos += part.length
  }
  return out
}

async function zipTempFiles(): Promise<string[]> {
  const names = await readdir(tmpdir())
  return names.filter((name) => name.startsWith('etlo-zip-') && name.endsWith('.zip'))
}

async function expectNoLeakedTempFiles(run: () => Promise<void>) {
  const before = new Set(await zipTempFiles())
  await run()
  const leaked = (await zipTempFiles()).filter((name) => !before.has(name))
  expect(leaked).toEqual([])
}

interface Heard {
  host: string
  path: string
  authorization: string | null
  apiHeader: string | null
  extraHeader: string | null
  scriptHeader: string | null
}

function dualHostServer(answer: (url: URL, request: Request) => Response) {
  const heard: Heard[] = []
  const fetch = (request: Request) => {
    const url = new URL(request.url)
    heard.push({
      host: url.hostname,
      path: `${url.pathname}${url.search}`,
      authorization: request.headers.get('authorization'),
      apiHeader: request.headers.get('x-account'),
      extraHeader: request.headers.get('x-key'),
      scriptHeader: request.headers.get('x-script'),
    })
    return answer(url, request)
  }
  const api = localServer(fetch)
  const other = Bun.serve({ hostname: '::1', port: api.port, fetch })
  onCleanup(() => other.stop(true))
  return { heard, port: api.port! }
}

const scriptFileSpec = (port: number, hosts: string[]) => ({
  id: 'script_file',
  name: 'Script File',
  hosts,
  baseUrl: `http://127.0.0.1:${port}`,
  headers: { 'x-account': 'acme' },
  config: [{ key: 'token', label: 'Token', type: 'secret' as const, required: true }],
  auth: {
    type: 'bearer' as const,
    token: '{{ secrets.token }}',
    extra: { headers: { 'x-key': '{{ secrets.token }}' }, params: { key: '{{ secrets.token }}' } },
  },
  streams: [
    {
      name: 'item',
      script: 'item.js',
      primaryKey: ['id'],
      schema: { type: 'object' as const, properties: { id: { type: 'integer' as const } } },
    },
  ],
})

async function syncScript(
  port: number,
  hosts: string[],
  script: string,
  options: { secret?: string; log?: ReturnType<typeof recordingLogger>['log'] } = {},
) {
  const engine = await openTestEngine({ allowPrivateNetwork: true, log: options.log })
  await engine.saveConnector(owner, scriptFileSpec(port, hosts), { scriptTexts: { item: script } })
  await workspaceOf(engine).saveSource({
    id: 'script_file',
    name: 'Script File',
    connector: 'script_file',
    config: {},
  })
  await saveSourceSecrets(engine, 'script_file', { token: options.secret ?? 'tok-script-file-1' })
  const outcome = await engine.sync(owner, 'script_file')
  return { engine, outcome }
}

describe('stream script file() host, redirect and credential boundaries', () => {
  test('refuses an undeclared host directly and via redirect, never contacting it', async () => {
    const { heard, port } = dualHostServer((url) => {
      if (url.pathname === '/redirect') {
        return Response.redirect(`http://localhost:${port}/moved.jsonl`, 302)
      }
      return new Response('{"id":1}\n')
    })

    const direct = await syncScript(
      port,
      ['127.0.0.1'],
      `export default async function* read({ file }) {\n  yield* file('http://localhost:${port}/export.jsonl', { format: 'jsonl' })\n}\n`,
    )
    expect(direct.outcome.status).toBe('failed')
    expect(direct.outcome.error).toContain(
      'Connector "script_file" tried to reach localhost, which isn\'t in its hosts (127.0.0.1)',
    )
    expect(heard).toEqual([])

    const viaRedirect = await syncScript(
      port,
      ['127.0.0.1'],
      `export default async function* read({ file }) {\n  yield* file('/redirect', { format: 'jsonl' })\n}\n`,
    )
    expect(viaRedirect.outcome.status).toBe('failed')
    expect(viaRedirect.outcome.error).toContain('Connector "script_file" tried to reach localhost')
    expect(heard.map((h) => h.host)).toEqual(['127.0.0.1'])
  })

  test('strips auth, auth extras and spec headers off-origin and across redirects, and script headers never replace auth', async () => {
    const secret = 's3cret-file-auth'
    const { heard, port } = dualHostServer((url) => {
      if (url.pathname === '/hop') return Response.redirect(`http://localhost:${port}/landed.jsonl`, 302)
      if (url.pathname === '/own.jsonl') return new Response('{"id":1}\n')
      if (url.pathname === '/other.jsonl') return new Response('{"id":2}\n')
      return new Response('{"id":3}\n')
    })
    const script = [
      'export default async function* read({ file }) {',
      "  yield* file('/own.jsonl', { format: 'jsonl', requestHeaders: { Authorization: 'Bearer spoofed', 'x-script': 'a' } })",
      `  yield* file('http://localhost:${port}/other.jsonl', { format: 'jsonl' })`,
      "  yield* file('/hop', { format: 'jsonl' })",
      '}',
    ].join('\n')

    const { engine, outcome } = await syncScript(port, ['127.0.0.1', 'localhost'], script, { secret })

    expect(outcome.status).toBe('succeeded')
    expect(await duckdbOf(engine).rows('select id::int as id from script_file.item order by id')).toEqual([
      { id: 1 },
      { id: 2 },
      { id: 3 },
    ])
    expect(heard).toEqual([
      {
        host: '127.0.0.1',
        path: `/own.jsonl?key=${secret}`,
        authorization: `Bearer ${secret}`,
        apiHeader: 'acme',
        extraHeader: secret,
        scriptHeader: 'a',
      },
      {
        host: 'localhost',
        path: '/other.jsonl',
        authorization: null,
        apiHeader: null,
        extraHeader: null,
        scriptHeader: null,
      },
      {
        host: '127.0.0.1',
        path: `/hop?key=${secret}`,
        authorization: `Bearer ${secret}`,
        apiHeader: 'acme',
        extraHeader: secret,
        scriptHeader: null,
      },
      {
        host: 'localhost',
        path: '/landed.jsonl',
        authorization: null,
        apiHeader: null,
        extraHeader: null,
        scriptHeader: null,
      },
    ])
  })

  test('redacts pre-signed URL query strings from traces, logs and errors', async () => {
    const SIG_OK = 'X-Amz-Signature=sig-script-ok-111'
    const SIG_FAIL = 'X-Amz-Signature=sig-script-fail-222'

    async function runWith(answer: (url: URL) => Response, query: string) {
      const { log, lines } = recordingLogger()
      const server = localServer((request) => answer(new URL(request.url)))
      const target = `http://127.0.0.1:${server.port}/export.jsonl?${query}&X-Amz-Expires=60`
      const script = [
        'export default async function* read({ file, log }) {',
        `  log('downloading ${target}')`,
        `  yield* file('${target}', { format: 'jsonl' })`,
        '}',
      ].join('\n')
      const { engine, outcome } = await syncScript(server.port!, ['127.0.0.1'], script, { log })
      const texts = [
        outcome.error ?? '',
        JSON.stringify(await engine.syncHistory(owner, 'script_file', 10)),
        JSON.stringify(metaOf(engine).syncRuns.trace('script_file')),
        JSON.stringify(await streamRecordsOf(engine).of('script_file')),
        ...lines.map((line) => line.message),
      ]
      return { outcome, texts }
    }

    const ok = await runWith(() => new Response('{"id":1}\n'), SIG_OK)
    expect(ok.outcome.status).toBe('succeeded')

    const failed = await runWith(
      (url) => new Response(`AccessDenied for ${url.href}`, { status: 403 }),
      SIG_FAIL,
    )
    expect(failed.outcome.status).toBe('failed')
    expect(failed.outcome.error).toContain('/export.jsonl')

    for (const text of [...ok.texts, ...failed.texts]) {
      expect(text).not.toContain('sig-script-ok-111')
      expect(text).not.toContain('sig-script-fail-222')
    }
  })
})

describe('stream script file() archive and parser caps', () => {
  test('refuses ZIP path traversal and XML XXE from script file() and cleans up temp ZIPs', async () => {
    const traversalZip = buildZip([
      { name: 'ok.jsonl', data: '{"id":1}\n' },
      { name: '../escape.jsonl', data: '{"id":2}\n' },
    ])
    const zipServer = localServer(() => new Response(traversalZip))
    await expectNoLeakedTempFiles(async () => {
      const { outcome } = await syncScript(
        zipServer.port!,
        ['127.0.0.1'],
        `export default async function* read({ file }) {\n  yield* file('/bad.zip', { format: 'jsonl' })\n}\n`,
      )
      expect(outcome.status).toBe('failed')
      expect(outcome.error).toContain('path traversal')
    })

    const xxe =
      '<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]><root><item><id>&xxe;</id></item></root>'
    const xmlServer = localServer(() => new Response(xxe))
    const { outcome } = await syncScript(
      xmlServer.port!,
      ['127.0.0.1'],
      `export default async function* read({ file }) {\n  yield* file('/bad.xml', { format: 'xml', recordPath: 'root.item' })\n}\n`,
    )
    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('DTD declarations and external entities are not allowed')
  })

  test('stops a streaming ZIP bomb via script file() at archiveLimits and deletes temp file', async () => {
    const fourMbZeros = new Uint8Array(4 * 1024 * 1024)
    const bombZip = buildZip([
      { name: 'bomb.jsonl', data: fourMbZeros, method: 'deflate', overrideUncompressedSize: 16 },
    ])
    const server = localServer(() => new Response(bombZip))
    const engine = await openTestEngine()
    const script = `export default async function* read({ file }) {\n  yield* file('/bomb.zip', { format: 'jsonl' })\n}\n`
    const parsed = parseConnectorSpec(
      {
        id: 'script_bomb',
        name: 'Script Bomb',
        hosts: ['127.0.0.1'],
        baseUrl: `http://127.0.0.1:${server.port}`,
        streams: [
          {
            name: 'item',
            script: 'item.js',
            primaryKey: ['id'],
            schema: { type: 'object', properties: { id: { type: 'integer' } } },
          },
        ],
      },
      { 'item.js': script },
    )
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
    const connector = connectorFromSpec(parsed.spec, { 'item.js': script })
    const limits: ArchiveLimits = {
      maxCompressedBytes: 10 * 1024 * 1024,
      maxUncompressedBytes: 64 * 1024,
      maxEntries: 10_000,
    }
    const ctx = { ...connectorContext(), archiveLimits: limits }
    const [stream] = await connector.discover(ctx, { landed: [] })
    await expectNoLeakedTempFiles(async () => {
      const sync = testStreamSync(engine, { stream: stream!, mode: 'merge' }, { connector, ctx })
      await expect(sync.sync()).rejects.toThrow('ZIP archive uncompressed data exceeds')
      const landed = await duckdbOf(engine).rows<{ n: number }>('select count(*)::int as n from test.item')
      expect(landed).toEqual([{ n: 0 }])
    })
  })
})
