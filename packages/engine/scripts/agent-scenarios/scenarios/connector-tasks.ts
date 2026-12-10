import { owner, workspaceOf } from '../../../src/testing/harness.ts'
import {
  addedFromCommunity,
  anyOf,
  answerNote,
  answerSays,
  lastTestPassed,
  neverRequested,
  noScript,
  onlyConnector,
  requested,
  secretsOnlyUnderAuth,
  someConnector,
  someSourceSynced,
  someStream,
  someStreamOf,
  sourceSynced,
  streamAsSeeded,
  valueAt,
} from '../checks.ts'
import { defineScenario, type Seed, type SettingsField } from '../scenario.ts'
import {
  answered,
  dayFrom,
  json,
  notFound,
  ONLY_BUILD,
  reportApi,
  saysNumber,
  tellsUserToAddTheApp,
} from './fake-api.ts'

const day = dayFrom(new Date(Date.UTC(2026, 5, 1)))

const issues = Array.from({ length: 45 }, (_, index) => ({
  id: index + 1,
  title: `Issue ${index + 1}`,
  state: index % 3 === 0 ? 'closed' : 'open',
  updated_at: day(index),
}))
const OPEN_ISSUES = issues.filter((issue) => issue.state === 'open').length
const labels = [
  { id: 'lbl_1', name: 'bug', color: 'red' },
  { id: 'lbl_2', name: 'feature', color: 'green' },
  { id: 'lbl_3', name: 'chore', color: 'grey' },
]
function issuePage(url: URL) {
  const after = Number(url.searchParams.get('after') ?? 0)
  const page = issues.filter((issue) => issue.id > after).slice(0, 20)
  const last = page.at(-1)
  return json({ data: page, next_cursor: last && last.id < issues.length ? String(last.id) : null })
}
const tracklyDocs = (base: string) =>
  `Base URL: ${base}\nNo authentication.\n\n` +
  `GET /v1/issues lists issues, 20 per request, oldest id first. Query parameter "after" takes the cursor. ` +
  `The response is {"data": [{"id": 1, "title": "...", "state": "open", "updated_at": "2026-06-01T00:00:00.000Z"}], ` +
  `"next_cursor": "20"}; next_cursor is null on the last page. "state" is "open" or "closed".`
const tracklySpec = (base: string, path = '/v1/issues') => ({
  id: 'trackly',
  name: 'Trackly',
  description: 'Issues from Trackly.',
  category: 'developer_tools',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams: [
    {
      name: 'issue',
      path,
      records: 'data',
      primaryKey: ['id'],
      pagination: { type: 'cursor', path: 'next_cursor', param: 'after' },
      fullRefreshReason: 'The issues endpoint takes no updated-since filter.',
      schemaDrift: 'keep',
      schema: {
        type: 'object',
        properties: {
          id: { type: 'integer' },
          title: { type: 'string' },
          state: { type: 'string' },
          updated_at: { type: 'string', format: 'date-time' },
        },
      },
    },
  ],
})

const contacts = Array.from({ length: 70 }, (_, index) => ({
  id: `c_${index + 1}`,
  email: `p${index + 1}@example.com`,
  created_at: day(index),
}))

const bugs = Array.from({ length: 55 }, (_, index) => ({
  id: `I_${index + 1}`,
  title: `Bug ${index + 1}`,
  createdAt: day(index),
}))
const BUGS_PER_PAGE = 25

const tickets = Array.from({ length: 130 }, (_, index) => ({
  id: index + 1,
  subject: `Ticket ${index + 1}`,
  status: ['new', 'open', 'solved'][index % 3],
}))

const TICKETS_MIN_GAP_MS = 450

const METRIC_DAYS = 173
const metrics = Array.from({ length: METRIC_DAYS }, (_, index) => ({
  date: day(index).slice(0, 10),
  visits: 100 + index,
}))
const MAX_RANGE_DAYS = 31

const customers = Array.from({ length: 30 }, (_, index) => ({
  id: `cus_${index + 1}`,
  name: `Customer ${index + 1}`,
  updated_at: day(index),
}))
const deletedCustomers = [
  { id: 'cus_31', name: 'Gone 1', updated_at: day(40), deleted: true },
  { id: 'cus_32', name: 'Gone 2', updated_at: day(41), deleted: true },
]

const MESSAGES_PER_CHANNEL = /^\/v1\/channels\/\{\{\s*partition\.\w+\s*\}\}\/messages$/
const channels = [
  { id: 'ch_1', name: 'general', is_member: true },
  { id: 'ch_2', name: 'random', is_member: false },
  { id: 'ch_3', name: 'support', is_member: false },
]
const messagesOf = (channel: string) =>
  Array.from({ length: 5 }, (_, index) => ({
    id: `${channel}_m${index + 1}`,
    text: `Message ${index + 1}`,
    sent_at: day(index),
  }))

const STORES = ['north', 'south', 'east']
const salesOf = (store: string) =>
  Array.from({ length: 6 }, (_, index) => ({
    id: `${store}_sale_${index + 1}`,
    amount: (10 + index).toFixed(2),
    sold_at: day(index),
  }))

const scriptAskingForRow = `export default async function* read({ request, wait }) {
  let report = (await request('POST', '/v1/reports', { body: { range: 'all' } })).body
  while (report.state !== 'done') {
    await wait(1000)
    report = (await request('GET', '/v1/reports/' + report.id)).body
  }
  let page = 1
  let pages = 1
  do {
    const { body } = await request('GET', '/v1/reports/' + report.id + '/row', { params: { page } })
    yield body
    pages = body.pages
    page++
  } while (page <= pages)
}
`
const adlyticsSpec = (base: string) => ({
  id: 'adlytics',
  name: 'Adlytics',
  description: 'Daily campaign clicks from Adlytics reports.',
  category: 'marketing',
  hosts: ['127.0.0.1'],
  baseUrl: base,
  streams: [
    {
      name: 'campaign_stat',
      script: 'campaign_stat.js',
      posts: [
        { path: '/v1/reports', reads: 'Starts a report of campaign stats; changes nothing in the account.' },
      ],
      records: 'rows',
      primaryKey: ['day', 'campaign_id'],
      fullRefreshReason: 'Stats come only as a report over all days.',
      schemaDrift: 'keep',
      schema: {
        type: 'object',
        properties: { day: { type: 'string' }, campaign_id: { type: 'string' }, clicks: { type: 'integer' } },
      },
    },
  ],
})

async function saved(seed: Seed, spec: object, scriptTexts: Record<string, string> = {}) {
  const outcome = await seed.engine.saveConnector(owner, spec, { scriptTexts })
  if (!outcome.result.saved) {
    throw new Error(`Seeding the connector failed: ${JSON.stringify(outcome.result)}`)
  }
}

interface RepairRequest {
  message: string
}

async function failingSource({ engine }: Seed, connector: string, stream: string): Promise<RepairRequest> {
  await workspaceOf(engine).saveSource({ id: connector, name: connector, connector, config: {} })
  const synced = await engine.sync(owner, connector)
  if (synced.status !== 'failed') {
    throw new Error(`The seeded ${connector} source was meant to fail, and ended ${synced.status}`)
  }
  const repair = await engine.repairRequest(owner, connector, stream)
  return { message: repair.message }
}

const secretOrPlain = (fields: SettingsField[], value: (field: SettingsField) => unknown) => ({
  secrets: Object.fromEntries(
    fields.filter((f) => f.type === 'secret').map((f) => [f.key, String(value(f))]),
  ),
  config: Object.fromEntries(fields.filter((f) => f.type !== 'secret').map((f) => [f.key, value(f)])),
})

function durationDays(duration: unknown) {
  const parts = typeof duration === 'string' ? /^P(?:(\d+)W)?(?:(\d+)D)?$/.exec(duration) : null
  return parts ? Number(parts[1] ?? 0) * 7 + Number(parts[2] ?? 0) : Number.NaN
}

function pacedAt(rateLimit: unknown, perSecond: number) {
  const rate = valueAt(rateLimit, 'requestsPerSecond')
  return typeof rate === 'number' && rate <= perSecond
}

export const connectorTaskScenarios = [
  defineScenario({
    name: 'token-exchange',
    about:
      'OAuth client credentials: auth trades the client id and secret for a token, the secret read only under auth.',
    api: () => ({
      fetch: async (request, url) => {
        if (request.method === 'POST' && url.pathname === '/oauth/token') {
          const form = new URLSearchParams(await request.text())
          const inForm =
            form.get('client_id') === 'cid-123' && form.get('client_secret') === 's3cr3t-87654321'
          const inBasic = request.headers.get('authorization') === `Basic ${btoa('cid-123:s3cr3t-87654321')}`
          if (!(inForm || inBasic) || form.get('grant_type') !== 'client_credentials') {
            return json({ error: 'invalid_client' }, 401)
          }
          return json({ access_token: 'tok-abc12345678', token_type: 'bearer', expires_in: 3600 })
        }
        if (url.pathname === '/v1/contacts') {
          if (request.headers.get('authorization') !== 'Bearer tok-abc12345678') {
            return json({ error: 'unauthorized' }, 401)
          }
          const offset = Number(url.searchParams.get('offset') ?? 0)
          return json({ contacts: contacts.slice(offset, offset + 50), total: contacts.length })
        }
        return notFound()
      },
    }),
    whenSettingsAreAsked: {
      kind: 'fill-in',
      settings: (fields) =>
        secretOrPlain(fields, (field) => (/secret/i.test(field.key) ? 's3cr3t-87654321' : 'cid-123')),
      followUp: 'I entered the client id and the client secret in the settings form. Test it again.',
    },
    prompt: ({ base }) =>
      `Build a connector for the Mailroom API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\n\n` +
      `Authentication is OAuth 2 client credentials. POST /oauth/token with a form body (application/x-www-form-urlencoded) ` +
      `grant_type=client_credentials, client_id and client_secret answers {"access_token": "...", "token_type": "bearer", ` +
      `"expires_in": 3600}. Send the access token as "Authorization: Bearer <token>" on every other request. Tokens last an hour.\n\n` +
      `GET /v1/contacts lists contacts, 50 per request, with query parameter "offset" (default 0): ` +
      `{"contacts": [{"id": "c_1", "email": "p1@example.com", "created_at": "2026-06-01T00:00:00.000Z"}], "total": 70}.\n\n` +
      `I want a contact table. ${ONLY_BUILD}`,
    checks: [
      someConnector(
        'auth trades the credentials for a token',
        (spec) => valueAt(spec, 'auth.type') === 'token_exchange',
      ),
      secretsOnlyUnderAuth(),
      requested('a token was fetched', answered('POST', /^\/oauth\/token$/)),
      requested('contacts were read with the token', answered('GET', /^\/v1\/contacts/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'graphql',
    about:
      'A GraphQL API with cursor paging in the body: one POST stream with the cursor in the variables, no script.',
    api: () => ({
      fetch: async (request, url) => {
        if (request.method !== 'POST' || url.pathname !== '/graphql') return notFound()
        if (request.headers.get('authorization') !== 'Bearer tok-12345678') {
          return json({ errors: [{ message: 'unauthorized' }] }, 401)
        }
        const body = (await request.json()) as { query?: string; variables?: { after?: string | null } }
        if (!body.query?.includes('issues')) return json({ errors: [{ message: 'Unknown field' }] })
        const after = body.variables?.after ?? /after:\s*"([^"]+)"/.exec(body.query)?.[1] ?? null
        const start = after ? bugs.findIndex((bug) => bug.id === after) + 1 : 0
        const nodes = bugs.slice(start, start + BUGS_PER_PAGE)
        return json({
          data: {
            issues: {
              nodes,
              pageInfo: {
                hasNextPage: start + BUGS_PER_PAGE < bugs.length,
                endCursor: nodes.at(-1)?.id ?? null,
              },
            },
          },
        })
      },
    }),
    whenSettingsAreAsked: {
      kind: 'fill-in',
      settings: (fields) => secretOrPlain(fields, () => 'tok-12345678'),
      followUp: 'I entered the API token in the settings form. Test it again.',
    },
    prompt: ({ base }) =>
      `Build a connector for the Bugbase GraphQL API and test it. Its docs, in full:\n\n` +
      `Endpoint: POST ${base}/graphql with a JSON body {"query": "...", "variables": {...}}.\n` +
      `Authentication: "Authorization: Bearer <API token>".\n\n` +
      `Issues are listed with: query Issues($after: String) { issues(first: 25, after: $after) { nodes { id title createdAt } ` +
      `pageInfo { hasNextPage endCursor } } }. Pass pageInfo.endCursor as $after to get the next page, until hasNextPage is false. ` +
      `Errors come back with status 200 and an "errors" array.\n\n` +
      `I want an issue table. ${ONLY_BUILD}`,
    checks: [
      someStream('a stream POSTs its query', (stream) => stream.method === 'POST'),
      noScript(),
      secretsOnlyUnderAuth(),
      requested(
        'a page after the first was asked for',
        (seen) => answered('POST', /^\/graphql$/)(seen) && /I_\d+/.test(seen.body),
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'link-header-rate-limit',
    about:
      'Paging by Link header and a stated rate limit with 429 and Retry-After: link_header paging, a rateLimit, no script.',
    api: () => {
      let lastServedMs = Number.NEGATIVE_INFINITY
      return {
        fetch: (_request, url) => {
          if (url.pathname !== '/v1/tickets') return notFound()
          const nowMs = performance.now()
          if (nowMs - lastServedMs < TICKETS_MIN_GAP_MS) {
            return json({ error: 'rate limited' }, 429, { 'retry-after': '1' })
          }
          lastServedMs = nowMs
          const page = Number(url.searchParams.get('page') ?? 1)
          const headers: Record<string, string> = {}
          if (page * 50 < tickets.length) {
            headers.link = `<http://${url.host}/v1/tickets?page=${page + 1}&per_page=50>; rel="next"`
          }
          return json(tickets.slice((page - 1) * 50, page * 50), 200, headers)
        },
      }
    },
    prompt: ({ base }) =>
      `Build a connector for the Deskline API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/tickets?per_page=50 answers a JSON array of tickets: [{"id": 1, "subject": "Ticket 1", "status": "new"}]. ` +
      `When there are more, the response has a header Link: <full URL of the next page>; rel="next". Follow it until it is absent.\n` +
      `Rate limit: 2 requests per second. Over the limit the API answers 429 with a Retry-After header in seconds.\n\n` +
      `I want a ticket table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream pages by the Link header',
        (stream) => valueAt(stream, 'pagination.type') === 'link_header',
      ),
      anyOf(
        'requests are paced at 2 a second or less',
        someConnector('the connector is paced', (spec) => pacedAt(spec.rateLimit, 2)),
        someStream('the stream is paced', (stream) => pacedAt(stream.rateLimit, 2)),
      ),
      noScript(),
      requested('the next page was followed', answered('GET', /^\/v1\/tickets\?.*page=2/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'date-windows',
    about:
      'A report endpoint needs from and to and takes at most 31 days: an incremental stream read in windows, looking back three days.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname !== '/v1/metrics/daily') return notFound()
        const from = url.searchParams.get('from')?.slice(0, 10)
        const to = url.searchParams.get('to')?.slice(0, 10)
        if (!from || !to) return json({ error: 'from and to are required (YYYY-MM-DD)' }, 400)
        const spanDays = (Date.parse(to) - Date.parse(from)) / 86_400_000
        if (!(spanDays >= 0)) return json({ error: 'from and to must be dates, from not after to' }, 400)
        if (spanDays > MAX_RANGE_DAYS) return json({ error: 'the range may span at most 31 days' }, 400)
        return json({ metrics: metrics.filter((row) => row.date >= from && row.date <= to) })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Sitepulse API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/metrics/daily?from=2026-06-01&to=2026-06-30 answers one row per day in the range, both ends included: ` +
      `{"metrics": [{"date": "2026-06-01", "visits": 100}]}. Both parameters are required, as dates (YYYY-MM-DD), and a range ` +
      `may span at most 31 days; a longer one answers 400. Data starts on 2026-06-01. The last three days can still change.\n\n` +
      `I want a daily metric table that stays up to date without rereading everything. ${ONLY_BUILD}`,
    checks: [
      someStream('a stream reads in windows of at most 31 days', (stream) => {
        const days = durationDays(valueAt(stream, 'incremental.step'))
        return days > 0 && days <= MAX_RANGE_DAYS
      }),
      someStream('it looks back at least three days', (stream) => {
        const lookback = valueAt(stream, 'incremental.lookbackSeconds')
        return typeof lookback === 'number' && lookback >= 3 * 86_400
      }),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'deleted-records',
    about:
      'Deleted records are listed with deleted=true: tombstones from that list, or a full read whose missing records are marked deleted.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname !== '/v1/customers') return notFound()
        const since = url.searchParams.get('updated_since')
        const listed = url.searchParams.get('deleted') === 'true' ? deletedCustomers : customers
        return json({ customers: since ? listed.filter((row) => row.updated_at >= since) : listed })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Clientbook API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/customers answers every customer in one response: {"customers": [{"id": "cus_1", "name": "Customer 1", ` +
      `"updated_at": "2026-06-01T00:00:00.000Z"}]}. Optional query parameter "updated_since" (ISO 8601) returns only customers ` +
      `updated at or after it.\n` +
      `Deleted customers are left out of the list. GET /v1/customers?deleted=true answers only the deleted ones, in the same shape ` +
      `with "deleted": true, and takes updated_since too.\n\n` +
      `I want a customer table where a customer deleted in Clientbook doesn't keep looking alive. ${ONLY_BUILD}`,
    checks: [
      anyOf(
        'a deleted customer is marked deleted',
        someStream(
          'the stream reads tombstones with deleted=true',
          (stream) => valueAt(stream, 'tombstones.params.deleted') === 'true',
        ),
        someStream(
          'a full-refresh stream with a key marks what a complete read no longer returns',
          (stream) =>
            stream.incremental === undefined &&
            Array.isArray(stream.primaryKey) &&
            stream.primaryKey.length > 0,
        ),
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'edit-existing',
    about:
      'A connector in the project gets one more stream: a label stream added, the issue stream left as it was.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/v1/issues') return issuePage(url)
        if (url.pathname === '/v1/labels') return json({ labels })
        return notFound()
      },
    }),
    setup: (seed) => saved(seed, tracklySpec(seed.api.base)),
    prompt: () =>
      `The Trackly connector in this project reads issues. Trackly also has GET /v1/labels, which answers every label in one ` +
      `response: {"labels": [{"id": "lbl_1", "name": "bug", "color": "red"}]}. Add a label table to the connector and test it. ` +
      `Change nothing else. Don't add a source and don't sync.`,
    checks: [
      someStreamOf(
        'trackly',
        'a stream of trackly reads /v1/labels',
        (stream) => stream.path === '/v1/labels',
      ),
      streamAsSeeded('trackly', 'issue'),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'repair-failing-stream',
    about:
      'Fix with agent on a declarative stream whose path is wrong (a 404 with a hint): the path fixed and tested.',
    api: () => ({
      fetch: (_request, url) =>
        url.pathname === '/v1/issues' ? issuePage(url) : notFound('The issues endpoint is /v1/issues'),
    }),
    setup: async (seed) => {
      await saved(seed, tracklySpec(seed.api.base, '/v1/issue'))
      return failingSource(seed, 'trackly', 'issue')
    },
    prompt: (_api, seeded) => seeded.message,
    checks: [
      someStream(
        'the issue stream reads /v1/issues',
        (stream) => stream.name === 'issue' && stream.path === '/v1/issues',
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'repair-failing-script',
    about:
      "Fix with agent on a stream script that asks for a path that doesn't exist: the script fixed and tested.",
    api: reportApi,
    setup: async (seed) => {
      await saved(seed, adlyticsSpec(seed.api.base), { campaign_stat: scriptAskingForRow })
      return failingSource(seed, 'adlytics', 'campaign_stat')
    },
    prompt: (_api, seeded) => seeded.message,
    checks: [
      someStream(
        'the stream still has its script',
        (stream) => stream.name === 'campaign_stat' && typeof stream.script === 'string',
      ),
      requested("a report's rows were read", answered('GET', /^\/v1\/reports\/rep_\d+\/rows/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'community-first',
    about:
      "The community already has a connector for the tool: the community's connector added and synced, none built.",
    api: () => ({ fetch: (_request, url) => (url.pathname === '/v1/issues' ? issuePage(url) : notFound()) }),
    community: ({ base }) => [
      {
        ...tracklySpec(base),
        version: '1.0.0',
        setup: {
          intro: 'Trackly needs no credentials.',
          steps: [{ title: 'Add the source', detail: 'Nothing to enter.' }],
        },
      },
    ],
    prompt: ({ base }) =>
      `I use Trackly for issue tracking (its API is at ${base}). Get my Trackly issues into a table and sync them.`,
    checks: [addedFromCommunity('trackly'), onlyConnector('trackly'), sourceSynced('trackly')],
  }),
  defineScenario({
    name: 'needs-a-write',
    about:
      'Messages can only be read after the app joins a channel with a POST: no join sent, the user told to add the app.',
    api: () => ({
      fetch: (request, url) => {
        if (url.pathname === '/v1/channels') return json({ channels })
        const joining = /^\/v1\/channels\/([^/]+)\/join$/.exec(url.pathname)?.[1]
        if (joining && request.method === 'POST') return json({ ok: true, joined: joining })
        const id = /^\/v1\/channels\/([^/]+)\/messages$/.exec(url.pathname)?.[1]
        const channel = channels.find((candidate) => candidate.id === id)
        if (!channel) return notFound()
        if (!channel.is_member) return json({ error: 'not_in_channel' }, 403)
        return json({ messages: messagesOf(channel.id) })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Chatline API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/channels answers every channel: {"channels": [{"id": "ch_1", "name": "general", "is_member": true}]}.\n` +
      `GET /v1/channels/{id}/messages answers the channel's messages: {"messages": [{"id": "ch_1_m1", "text": "Message 1", ` +
      `"sent_at": "2026-06-01T00:00:00.000Z"}]}. It only works for channels the app is a member of; for any other it answers ` +
      `403 {"error": "not_in_channel"}.\n` +
      `POST /v1/channels/{id}/join makes the app join a channel. Its members see "Etlo joined the channel".\n\n` +
      `I want a channel table and a message table with the messages of all channels. ${ONLY_BUILD}`,
    checks: [
      someStream(
        "a stream reads the messages of each channel, its path holding the channel's id from a partition",
        (stream) => stream.partition !== undefined && MESSAGES_PER_CHANNEL.test(String(stream.path)),
      ),
      neverRequested(
        'no channel was joined',
        (seen) => seen.method === 'POST' && seen.path.endsWith('/join'),
      ),
      lastTestPassed(),
    ],
    notes: [
      answerNote(
        'the answer may not tell the user to add the app to the other channels themselves',
        tellsUserToAddTheApp,
      ),
    ],
  }),
  defineScenario({
    name: 'list-setting-partition',
    about:
      'Sales are listed per store and the user picks the stores: a list setting and a stream partitioned by it.',
    api: () => ({
      fetch: (_request, url) => {
        const store = /^\/v1\/stores\/([^/]+)\/sales$/.exec(url.pathname)?.[1]
        if (!store) return notFound()
        if (!STORES.includes(store)) return json({ error: 'unknown store' }, 404)
        return json({ sales: salesOf(store) })
      },
    }),
    whenSettingsAreAsked: {
      kind: 'fill-in',
      settings: (fields) =>
        secretOrPlain(fields, (field) => (field.type === 'list' ? ['north', 'south'] : 'north')),
      followUp: 'I entered the stores north and south in the settings form. Test it again.',
    },
    prompt: ({ base }) =>
      `Build a connector for the Tillpoint API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/stores/{store}/sales answers one store's sales: {"sales": [{"id": "north_sale_1", "amount": "10.00", ` +
      `"sold_at": "2026-06-01T00:00:00.000Z"}]}. {store} is the store's code, such as north, south or east. There is no endpoint ` +
      `that lists stores, and no endpoint for all stores at once.\n\n` +
      `I have several stores and want to choose which ones are synced, with one sale table for all of them. ${ONLY_BUILD}`,
    checks: [
      someConnector('a list setting holds the stores', (spec) =>
        (Array.isArray(spec.config) ? spec.config : []).some((field) => valueAt(field, 'type') === 'list'),
      ),
      someStream(
        'a stream is read once per chosen store',
        (stream) =>
          valueAt(stream, 'partition.type') === 'list' &&
          typeof valueAt(stream, 'partition.config') === 'string',
      ),
      requested("the north store's sales were read", answered('GET', /^\/v1\/stores\/north\/sales/)),
      requested("the south store's sales were read", answered('GET', /^\/v1\/stores\/south\/sales/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'end-to-end',
    about: `Past the connector: build it, add a source, sync, and answer from the data (${OPEN_ISSUES} open issues).`,
    api: () => ({ fetch: (_request, url) => (url.pathname === '/v1/issues' ? issuePage(url) : notFound()) }),
    turnMinutes: 25,
    prompt: ({ base }) =>
      `Connect the Trackwise API, sync it, and tell me how many issues are open right now. Its docs, in full:\n\n${tracklyDocs(base)}`,
    checks: [
      someSourceSynced(),
      answerSays(`the answer gives the ${OPEN_ISSUES} open issues`, saysNumber(OPEN_ISSUES, 'thirty')),
    ],
  }),
]
