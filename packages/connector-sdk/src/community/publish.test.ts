import { expect, test } from 'bun:test'
import { claimCommunityHandle, publishToCommunity } from './publish.ts'
import { tableSnapshot } from './table-changes.ts'
import { parseConnectorSpec, type ConnectorSpecInput } from '../declarative/interpreter.ts'

const TOKEN = 'maintainer-token-4c1d9e'

const spec: ConnectorSpecInput = {
  id: 'helpdesk',
  name: 'Helpdesk',
  version: '1.1.0',
  category: 'support',
  setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
  config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
  auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
  hosts: ['api.helpdesk.test'],
  baseUrl: 'https://api.helpdesk.test',
  streams: [
    {
      name: 'ticket',
      path: '/tickets',
      records: 'tickets',
      primaryKey: ['id'],
      schema: {
        type: 'object',
        properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
      },
      incremental: { cursorField: 'updated_at', param: 'since' },
      schemaDrift: 'drop',
    },
  ],
}

function publication() {
  const parsed = parseConnectorSpec(spec)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return { spec, record: { sourceMaterial: [] }, tables: tableSnapshot(parsed.spec, parsed.facts) }
}

async function problemsWhenWorker(fetch: (input: string, init: RequestInit) => Promise<Response>) {
  const writer = { url: 'https://community.etlo.test/', token: TOKEN }
  const published = await publishToCommunity(writer, '@etlo/helpdesk', publication(), null, { fetch })
  if (!('problems' in published)) throw new Error('accepted')
  return published.problems.map((p) => p.message)
}

const echoedAuthorization = (init: RequestInit) => new Headers(init.headers).get('authorization') ?? ''

test("the token never shows in a problem, even where the Worker's answer quotes the request", async () => {
  const refusedAsJson = await problemsWhenWorker(async (_url, init) =>
    Response.json(
      { problems: [{ path: [], message: `refused ${echoedAuthorization(init)}` }] },
      { status: 403 },
    ),
  )
  const refusedAsText = await problemsWhenWorker(
    async (_url, init) => new Response(`denied for ${echoedAuthorization(init)}`, { status: 401 }),
  )
  const unanswered = await problemsWhenWorker(async (_url, init) => {
    throw new Error(`socket closed after ${echoedAuthorization(init)}`)
  })

  expect(refusedAsJson).toEqual(['refused Bearer ***'])
  expect(refusedAsText).toEqual(['HTTP 401: denied for Bearer ***'])
  expect(unanswered).toHaveLength(1)
  expect(unanswered[0]).toContain('Bearer ***')
  expect([...refusedAsJson, ...refusedAsText, ...unanswered].join('\n')).not.toContain(TOKEN)
})

test("a publish redirected to another page's 200 is a problem, not a publication", async () => {
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch: (request) =>
      new URL(request.url).pathname === '/login'
        ? new Response('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } })
        : new Response(null, { status: 303, headers: { location: '/login' } }),
  })
  try {
    const writer = { url: `http://127.0.0.1:${server.port}`, token: TOKEN }

    const published = await publishToCommunity(writer, '@etlo/helpdesk', publication(), null)

    expect(published).toEqual({
      problems: [
        {
          path: [],
          message: expect.stringContaining('by something other than the community Worker'),
        },
      ],
    })
  } finally {
    await server.stop(true)
  }
})

test('a publish counts as sent when the Worker answers with the id and the version it took', async () => {
  let sentUrl = ''
  const published = await publishToCommunity(
    { url: 'https://community.etlo.test', token: TOKEN },
    '@etlo/helpdesk',
    publication(),
    null,
    {
      fetch: async (url) => {
        sentUrl = url
        return Response.json({ id: '@etlo/helpdesk', version: '1.1.0' })
      },
    },
  )

  expect(sentUrl).toBe('https://community.etlo.test/connectors/@etlo/helpdesk')
  expect(published).toMatchObject({ accepted: { spec: { version: '1.1.0' } } })
})

test('a token that the cut of a long answer would split never shows in part', async () => {
  const beforeTheCut = 'x'.repeat(180)
  const refused = await problemsWhenWorker(
    async (_url, init) => new Response(`${beforeTheCut} ${echoedAuthorization(init)}`, { status: 401 }),
  )
  const answeredByAnotherPage = await problemsWhenWorker(
    async (_url, init) => new Response(`${beforeTheCut} ${echoedAuthorization(init)}`, { status: 200 }),
  )

  expect([...refused, ...answeredByAnotherPage].join('\n')).not.toContain(TOKEN.slice(0, 8))
})

test("every problem in the Worker's refusal comes back, each masked by itself", async () => {
  const refused = await problemsWhenWorker(async () =>
    Response.json(
      {
        problems: [
          { path: [], message: 'set password=server-value' },
          { path: ['base'], message: 'second problem' },
        ],
      },
      { status: 422 },
    ),
  )

  expect(refused).toEqual(['set password=***', 'second problem'])
})

test("the token never shows in a problem's path either", async () => {
  const writer = { url: 'https://community.etlo.test/', token: TOKEN }
  const published = await publishToCommunity(writer, '@etlo/helpdesk', publication(), null, {
    fetch: async (_url, init) =>
      Response.json(
        { problems: [{ path: ['headers', echoedAuthorization(init), 0], message: 'refused' }] },
        { status: 403 },
      ),
  })

  if (!('problems' in published)) throw new Error('accepted')
  expect(published.problems.map((problem) => problem.path)).toEqual([['headers', 'Bearer ***', 0]])
})

test('a refusal whose problems carry no path, or one that is not a list, still comes back', async () => {
  const withoutPath = await problemsWhenWorker(async () =>
    Response.json({ problems: [{ message: 'refused' }] }, { status: 422 }),
  )
  const withTextForPath = await problemsWhenWorker(async (_url, init) =>
    Response.json({ problems: [{ path: echoedAuthorization(init), message: 'refused' }] }, { status: 422 }),
  )

  expect(withoutPath).toEqual(['refused'])
  expect(withTextForPath).toEqual(['refused'])
})

test('claimCommunityHandle validates locally and posts handle + tokenHash to /handles', async () => {
  const hash = 'a'.repeat(64)
  const reserved = await claimCommunityHandle('https://community.etlo.test', 'etlo', hash, {
    fetch: async () => {
      throw new Error('should not call network')
    },
  })
  expect(reserved).toEqual({
    problems: [{ path: ['author'], message: 'The handle "@etlo" is reserved. Choose another.' }],
  })

  const sent: { url: string; method?: string; body?: string }[] = []
  const claimed = await claimCommunityHandle('https://community.etlo.test/', 'alex', hash, {
    fetch: async (url, init) => {
      sent.push({ url, method: init.method, body: String(init.body) })
      return Response.json({ handle: 'alex', claimed: true }, { status: 201 })
    },
  })
  expect(claimed).toEqual({ claimed: true, handle: 'alex' })
  expect(sent).toEqual([
    {
      url: 'https://community.etlo.test/handles',
      method: 'POST',
      body: JSON.stringify({ handle: 'alex', tokenHash: hash }),
    },
  ])
})
