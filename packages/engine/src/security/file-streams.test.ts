import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import { localServer } from './fixtures.ts'

afterEach(cleanup)

async function syncFile(file: Record<string, unknown>, body: string) {
  const server = localServer(() => new Response(body))
  const engine = await openTestEngine({ allowPrivateNetwork: true })
  const workspace = workspaceOf(engine)
  await workspace.saveConnectorSpec('feed', {
    id: 'feed',
    name: 'Feed',
    hosts: ['127.0.0.1'],
    baseUrl: `http://127.0.0.1:${server.port}`,
    streams: [
      {
        name: 'item',
        path: '/feed',
        file,
        primaryKey: ['id'],
        schema: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            title: { type: 'string' },
          },
        },
      },
    ],
  })
  await workspace.saveSource({ id: 'feed', name: 'Feed', connector: 'feed', config: {} })
  return engine.sync(owner, 'feed')
}

describe('xml and json_array file stream security', () => {
  test('refuses XML XXE file-read payloads without expanding external entities', async () => {
    const xxe =
      '<?xml version="1.0"?>' +
      '<!DOCTYPE foo [ <!ENTITY xxe SYSTEM "file:///etc/passwd"> ]>' +
      '<rss><channel><item><id>1</id><title>&xxe;</title></item></channel></rss>'

    const outcome = await syncFile({ format: 'xml', recordPath: 'rss.channel.item' }, xxe)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('DTD declarations and external entities are not allowed')
    expect(outcome.error).not.toContain('root:')
  })

  test('refuses XML external DTD declarations without making any outbound request', async () => {
    const dtdHits: string[] = []
    const evilServer = localServer((request) => {
      dtdHits.push(request.url)
      return new Response('<!ENTITY xxe "pwned">')
    })
    const payload =
      `<!DOCTYPE rss SYSTEM "http://127.0.0.1:${evilServer.port}/evil.dtd">` +
      '<rss><channel><item><id>1</id><title>ok</title></item></channel></rss>'

    const outcome = await syncFile({ format: 'xml', recordPath: 'rss.channel.item' }, payload)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('DTD declarations and external entities are not allowed')
    expect(dtdHits).toEqual([])
  })

  test('refuses XML billion-laughs entity expansion bombs immediately', async () => {
    const bomb = [
      '<!DOCTYPE lolz [',
      '  <!ENTITY lol "lol">',
      '  <!ENTITY lol2 "&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;&lol;">',
      '  <!ENTITY lol3 "&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;&lol2;">',
      '  <!ENTITY lol4 "&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;&lol3;">',
      ']>',
      '<rss><channel><item><id>1</id><title>&lol4;</title></item></channel></rss>',
    ].join('\n')

    const outcome = await syncFile({ format: 'xml', recordPath: 'rss.channel.item' }, bomb)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('DTD declarations and external entities are not allowed')
  })

  test('refuses unknown custom XML entities even without a DOCTYPE declaration', async () => {
    const payload = '<rss><channel><item><id>1</id><title>&xxe;</title></item></channel></rss>'

    const outcome = await syncFile({ format: 'xml', recordPath: 'rss.channel.item' }, payload)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('unsupported XML entity "&xxe;"')
  })

  test('refuses a single XML record exceeding 16 MB', async () => {
    const huge = `<rss><channel><item><id>1</id><title>${'a'.repeat(16 * 1024 * 1024)}</title></item></channel></rss>`

    const outcome = await syncFile({ format: 'xml', recordPath: 'rss.channel.item' }, huge)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('record 1 of the file is longer than 16 MB')
  })

  test('refuses a single JSON array record exceeding 16 MB', async () => {
    const huge = `[{"id":"1","title":"${'a'.repeat(16 * 1024 * 1024)}"}]`

    const outcome = await syncFile({ format: 'json_array' }, huge)

    expect(outcome.status).toBe('failed')
    expect(outcome.error).toContain('record 1 of the file is longer than 16 MB')
  })
})
