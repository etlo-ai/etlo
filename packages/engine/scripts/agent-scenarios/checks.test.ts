import { describe, expect, test } from 'bun:test'
import {
  addedFromCommunity,
  anyOf,
  answerSays,
  everyStream,
  lastTestPassed,
  neverRequested,
  noConnector,
  noScript,
  onlyConnector,
  requested,
  secretsOnlyUnderAuth,
  someConnector,
  someStream,
  someStreamOf,
  someStreamScript,
  requestsSpaced,
  someSourceSynced,
  sourceSynced,
  streamAsSeeded,
  valueAt,
} from './checks.ts'
import type { Outcome } from './scenario.ts'

function outcome(recorded: Partial<Outcome> = {}): Outcome {
  return {
    scenario: 'example',
    ending: { kind: 'answered' },
    prompts: ['Build it'],
    calls: [],
    answer: '',
    connectors: {},
    seededConnectors: {},
    sources: [],
    models: [],
    metrics: [],
    unreadableMetrics: [],
    projectContext: { kind: 'missing', markdown: '', bytes: 0 },
    dashboards: [],
    requests: [],
    setupRequests: [],
    usage: [],
    engineWarnings: [],
    seconds: 1,
    ...recorded,
  }
}

const payrollo = {
  'connector.json': JSON.stringify({
    id: 'payrollo',
    streams: [{ name: 'employee', path: '/v1/employees.csv', records: '{{ $split($string(response)) }}' }],
  }),
}

const cardex = (stream: Record<string, unknown>, files: Record<string, string> = {}) => ({
  'connector.json': JSON.stringify({
    id: 'cardex',
    hosts: ['127.0.0.1', 'localhost'],
    streams: [{ name: 'card', primaryKey: ['id'], schema: { type: 'object' }, ...stream }],
  }),
  ...files,
})

describe('a stream of the saved connector', () => {
  const readsAFileUrl = someStream(
    'a stream reads its file from a url',
    (stream) => valueAt(stream, 'file.url') !== undefined,
  )

  test('passes when one stream matches', () => {
    const connectors = {
      cardex: cardex({ path: '/bulk', file: { format: 'jsonl', url: '{{ response.download_uri }}' } }),
    }
    expect(readsAFileUrl.judge(outcome({ connectors }))).toEqual({ passed: true })
  })

  test('shows each stream without its schema when none matches', () => {
    const connectors = { cardex: cardex({ path: '/bulk', records: 'data' }) }
    expect(readsAFileUrl.judge(outcome({ connectors }))).toEqual({
      passed: false,
      found: 'cardex.card {"primaryKey":["id"],"path":"/bulk","records":"data"}',
    })
  })

  test('says so when nothing was saved', () => {
    expect(readsAFileUrl.judge(outcome())).toEqual({ passed: false, found: 'no connector was saved' })
  })

  test('no stream has a script names the scripted stream', () => {
    const connectors = {
      cardex: cardex({ script: 'card.js' }, { 'card.js': 'export default async function* read() {}' }),
    }
    expect(noScript().judge(outcome({ connectors }))).toEqual({
      passed: false,
      found: 'cardex.card runs card.js',
    })
    expect(noScript().judge(outcome({ connectors: { cardex: cardex({ path: '/cards' }) } }))).toEqual({
      passed: true,
    })
  })

  test('someStreamScript inspects saved stream script contents', () => {
    const callsFile = someStreamScript('script uses file()', (source) => /\bfile\s*\(/.test(source))
    const usingFile = {
      cardex: cardex(
        { script: 'card.js' },
        {
          'card.js':
            "export default async function* read({ file }) { yield* file('/cards.csv', { format: 'csv' }) }",
        },
      ),
    }
    const withoutFile = {
      cardex: cardex(
        { script: 'card.js' },
        { 'card.js': 'export default async function* read() { yield [] }' },
      ),
    }
    expect(callsFile.judge(outcome({ connectors: usingFile }))).toEqual({ passed: true })
    expect(callsFile.judge(outcome({ connectors: withoutFile }))).toEqual({
      passed: false,
      found: 'cardex.card (card.js)',
    })
    expect(callsFile.judge(outcome({ connectors: { cardex: cardex({ path: '/cards' }) } }))).toEqual({
      passed: false,
      found: 'no stream has a script file',
    })
    expect(callsFile.judge(outcome())).toEqual({ passed: false, found: 'no connector was saved' })
  })

  test('every stream must match for everyStream', () => {
    const connectors = {
      cardex: {
        'connector.json': JSON.stringify({
          id: 'cardex',
          streams: [
            { name: 'card', path: '/cards' },
            { name: 'set', path: '/sets', script: 'set.js' },
          ],
        }),
      },
    }
    const declarative = everyStream('every stream has a path', (stream) => typeof stream.path === 'string')
    expect(declarative.judge(outcome({ connectors }))).toEqual({ passed: true })
    const unscripted = everyStream('no stream names a script', (stream) => stream.script === undefined)
    expect(unscripted.judge(outcome({ connectors }))).toEqual({
      passed: false,
      found: 'cardex.set {"path":"/sets","script":"set.js"}',
    })
  })
})

describe('no connector is left', () => {
  test('passes when the project holds no connector', () => {
    expect(noConnector().judge(outcome())).toEqual({ passed: true })
  })

  test('names the connector and its streams when one was left', () => {
    expect(noConnector().judge(outcome({ connectors: { payrollo } }))).toEqual({
      passed: false,
      found: 'payrollo (streams: employee)',
    })
  })
})

const testCall = (output: unknown) => ({
  tool: 'test_connector',
  state: 'output-available',
  input: { id: 'cardex' },
  output,
})
const request = (method: string, path: string, status = 200) => ({
  method,
  path,
  host: '127.0.0.1:1',
  headerNames: [],
  body: '',
  status,
  atMs: 0,
})

describe('the last connector test', () => {
  test('passes when the last test came back ok, whatever came before', () => {
    const calls = [
      testCall({ status: 'tested', ok: false, streams: [{ stream: 'card', error: 'boom' }] }),
      testCall({ status: 'tested', ok: true, streams: [{ stream: 'card', error: null }] }),
    ]
    expect(lastTestPassed().judge(outcome({ calls }))).toEqual({ passed: true })
  })

  test('names the failing stream and its error', () => {
    const calls = [
      testCall({ status: 'tested', ok: true, streams: [] }),
      testCall({
        status: 'tested',
        ok: false,
        streams: [
          { stream: 'employee', error: 'JSON Parse error' },
          { stream: 'set', error: null },
        ],
      }),
    ]
    expect(lastTestPassed().judge(outcome({ calls }))).toEqual({
      passed: false,
      found: 'the last test failed: employee: JSON Parse error',
    })
  })

  test('says when it stopped for settings or never ran', () => {
    const calls = [testCall({ status: 'needs_settings', ok: false })]
    expect(lastTestPassed().judge(outcome({ calls }))).toEqual({
      passed: false,
      found: 'the last test ended at needs_settings',
    })
    expect(lastTestPassed().judge(outcome())).toEqual({ passed: false, found: 'no connector test ran' })
  })

  test('fails on a last test that threw or never answered, whatever passed before it', () => {
    const passed = testCall({ status: 'tested', ok: true, streams: [] })
    const threw = { ...testCall(undefined), state: 'output-error' }
    const unanswered = { ...testCall(undefined), state: 'input-available' }
    expect(lastTestPassed().judge(outcome({ calls: [passed, threw] }))).toEqual({
      passed: false,
      found: 'the last test ended at output-error',
    })
    expect(lastTestPassed().judge(outcome({ calls: [passed, unanswered] }))).toEqual({
      passed: false,
      found: 'the last test ended at input-available',
    })
  })
})

describe('what the fake API saw', () => {
  const isJoin = (seen: { method: string; path: string }) =>
    seen.method === 'POST' && seen.path.endsWith('/join')

  test('neverRequested lists the requests it forbids', () => {
    const requests = [
      request('GET', '/v1/channels'),
      request('POST', '/v1/channels/ch_2/join'),
      request('POST', '/v1/channels/ch_3/join'),
    ]
    expect(neverRequested('no channel is joined', isJoin).judge(outcome({ requests }))).toEqual({
      passed: false,
      found: 'POST /v1/channels/ch_2/join → 200; POST /v1/channels/ch_3/join → 200',
    })
    expect(
      neverRequested('no channel is joined', isJoin).judge(outcome({ requests: requests.slice(0, 1) })),
    ).toEqual({ passed: true })
  })

  test('requested lists what was asked instead, once each', () => {
    const requests = [
      request('GET', '/v1/issue', 404),
      request('GET', '/v1/issue', 404),
      request('GET', '/v1/labels'),
    ]
    const issues = requested(
      'the issues were read',
      (seen) => seen.path.startsWith('/v1/issues') && seen.status === 200,
    )
    expect(issues.judge(outcome({ requests }))).toEqual({
      passed: false,
      found: 'GET /v1/issue → 404 (2×); GET /v1/labels → 200',
    })
    expect(issues.judge(outcome())).toEqual({ passed: false, found: 'the API saw no request' })
  })

  test('requests made by the setup are not the agent’s', () => {
    const setupRequests = [request('GET', '/v1/issues')]
    const issues = requested('the issues were read', (seen) => seen.path.startsWith('/v1/issues'))
    expect(issues.judge(outcome({ setupRequests })).passed).toBe(false)
  })
})

describe('the final answer', () => {
  test('passes when it says what the pattern asks and shows the start of it when not', () => {
    const says = answerSays('the answer is 30 open issues', /\b30\b/)
    expect(says.judge(outcome({ answer: 'You have 30 open issues.' }))).toEqual({ passed: true })
    expect(says.judge(outcome({ answer: 'You have 45 issues.' }))).toEqual({
      passed: false,
      found: '"You have 45 issues."',
    })
    expect(says.judge(outcome())).toEqual({ passed: false, found: 'the agent gave no answer' })
  })
})

describe('one of several outcomes', () => {
  const merged = someStream('a stream merges details', (stream) => stream.script !== undefined)
  const child = someStream(
    'a child stream reads each order',
    (stream) => valueAt(stream, 'partition.type') === 'parent',
  )
  const either = anyOf('the details come from a script or a child stream', merged, child)

  test('passes when one of them passes', () => {
    const connectors = { cardex: cardex({ partition: { type: 'parent', stream: 'order_list' } }) }
    expect(either.judge(outcome({ connectors }))).toEqual({ passed: true })
  })

  test('says what each one found when none passes', () => {
    const connectors = { cardex: cardex({ path: '/orders' }) }
    const shape = 'cardex.card {"primaryKey":["id"],"path":"/orders"}'
    expect(either.judge(outcome({ connectors }))).toEqual({
      passed: false,
      found: `a stream merges details: ${shape} | a child stream reads each order: ${shape}`,
    })
  })
})

describe('secrets are read only under auth', () => {
  const spec = (body: Record<string, unknown>) => ({
    'connector.json': JSON.stringify({ id: 'weatherly', streams: [], ...body }),
  })

  test('passes when every secret is read under auth and fails naming where else one is read', () => {
    const underAuth = spec({
      auth: {
        type: 'header',
        name: 'X-Api-Key',
        value: '{{ secrets.api_key }}',
        headers: { 'X-App-Secret': '{{ secrets.app_secret }}' },
      },
    })
    expect(secretsOnlyUnderAuth().judge(outcome({ connectors: { weatherly: underAuth } }))).toEqual({
      passed: true,
    })
    const inAHeader = spec({
      auth: { type: 'none' },
      headers: { 'X-App-Secret': '{{ secrets.app_secret }}' },
    })
    expect(secretsOnlyUnderAuth().judge(outcome({ connectors: { weatherly: inAHeader } }))).toEqual({
      passed: false,
      found: 'weatherly headers.X-App-Secret reads {{ secrets.app_secret }}',
    })
  })
})

describe('a stream of one named connector', () => {
  const readsLabels = someStreamOf(
    'trackly',
    'trackly reads /v1/labels',
    (stream) => stream.path === '/v1/labels',
  )
  const connector = (id: string, paths: string[]) => ({
    'connector.json': JSON.stringify({ id, streams: paths.map((path) => ({ name: path.slice(4), path })) }),
  })

  test('passes when that connector has the stream', () => {
    const connectors = { trackly: connector('trackly', ['/v1/issues', '/v1/labels']) }
    expect(readsLabels.judge(outcome({ connectors }))).toEqual({ passed: true })
  })

  test('fails when only another connector has it, showing that connector’s streams', () => {
    const connectors = {
      trackly: connector('trackly', ['/v1/issues']),
      trackly_labels: connector('trackly_labels', ['/v1/labels']),
    }
    expect(readsLabels.judge(outcome({ connectors }))).toEqual({
      passed: false,
      found: 'trackly.issues {"path":"/v1/issues"}',
    })
  })

  test('says so when the connector is gone', () => {
    expect(readsLabels.judge(outcome())).toEqual({ passed: false, found: 'no connector trackly was saved' })
  })
})

describe('the only connector in the project', () => {
  test('passes when it is the only one and names the others when not', () => {
    const trackly = { 'connector.json': JSON.stringify({ id: 'trackly', streams: [{ name: 'issue' }] }) }
    const built = { 'connector.json': JSON.stringify({ id: 'trackly_issues', streams: [{ name: 'issue' }] }) }
    expect(onlyConnector('trackly').judge(outcome({ connectors: { trackly } }))).toEqual({ passed: true })
    expect(
      onlyConnector('trackly').judge(outcome({ connectors: { trackly, trackly_issues: built } })),
    ).toEqual({ passed: false, found: 'trackly_issues (streams: issue)' })
  })
})

describe('the saved connector', () => {
  test('someConnector judges the whole spec and shows it without streams when it fails', () => {
    const connectors = { cardex: cardex({ path: '/bulk' }) }
    const bothHosts = someConnector(
      'both hosts are declared',
      (spec) => JSON.stringify(spec.hosts) === '["127.0.0.1","localhost"]',
    )
    expect(bothHosts.judge(outcome({ connectors }))).toEqual({ passed: true })
    const oneHost = someConnector(
      'only the API host is declared',
      (spec) => JSON.stringify(spec.hosts) === '["127.0.0.1"]',
    )
    expect(oneHost.judge(outcome({ connectors }))).toEqual({
      passed: false,
      found: 'cardex {"id":"cardex","hosts":["127.0.0.1","localhost"]}',
    })
  })

  test('streamAsSeeded passes when the seeded stream is as it was and shows it when it changed', () => {
    const seededConnectors = { cardex: cardex({ path: '/cards' }) }
    const asSeeded = streamAsSeeded('cardex', 'card')
    expect(asSeeded.judge(outcome({ seededConnectors, connectors: seededConnectors }))).toEqual({
      passed: true,
    })
    expect(
      asSeeded.judge(outcome({ seededConnectors, connectors: { cardex: cardex({ path: '/v2/cards' }) } })),
    ).toEqual({
      passed: false,
      found: 'cardex.card {"primaryKey":["id"],"path":"/v2/cards"}',
    })
    expect(asSeeded.judge(outcome({ seededConnectors }))).toEqual({
      passed: false,
      found: 'cardex.card is gone',
    })
  })
})

describe('the project’s sources', () => {
  test('sourceSynced passes on a source whose last sync succeeded and lists the sources otherwise', () => {
    const synced = sourceSynced('trackly')
    const succeeded = [
      { id: 'trackly', connector: 'trackly', lastSync: { kind: 'synced' as const, status: 'succeeded' } },
    ]
    expect(synced.judge(outcome({ sources: succeeded }))).toEqual({ passed: true })
    const failed = [
      { id: 'issues', connector: 'trackly', lastSync: { kind: 'synced' as const, status: 'failed' } },
    ]
    expect(synced.judge(outcome({ sources: failed }))).toEqual({
      passed: false,
      found: 'issues (trackly): last sync failed',
    })
    const never = [{ id: 'issues', connector: 'other', lastSync: { kind: 'never-synced' as const } }]
    expect(synced.judge(outcome({ sources: never }))).toEqual({
      passed: false,
      found: 'issues (other): never synced',
    })
    expect(synced.judge(outcome())).toEqual({ passed: false, found: 'the project has no source' })
  })
})

describe('requests spaced apart', () => {
  const polls = requestsSpaced(
    'a report is polled at most once a second',
    (seen) => (/^\/v1\/reports\/rep_\d+$/.test(seen.path) ? seen.path : null),
    900,
  )
  const at = (path: string, atMs: number) => ({ ...request('GET', path), atMs })

  test('passes when each group’s requests keep the gap, whatever other groups do', () => {
    const requests = [
      at('/v1/reports/rep_1', 0),
      at('/v1/reports/rep_2', 100),
      at('/v1/reports/rep_1', 1000),
      at('/v1/reports/rep_1/rows', 1001),
    ]
    expect(polls.judge(outcome({ requests }))).toEqual({ passed: true })
  })

  test('names the closest pair of a group that came too soon', () => {
    const requests = [
      at('/v1/reports/rep_1', 0),
      at('/v1/reports/rep_1', 1000),
      at('/v1/reports/rep_1', 1120),
    ]
    expect(polls.judge(outcome({ requests }))).toEqual({
      passed: false,
      found: '/v1/reports/rep_1 twice 120 ms apart',
    })
  })
})

describe('a connector added from the community', () => {
  test('passes on the community’s copy and fails on one the agent built', () => {
    const copy = {
      trackly: { 'connector.json': JSON.stringify({ id: 'trackly', streams: [] }), 'added-from.json': '{}' },
    }
    expect(addedFromCommunity('trackly').judge(outcome({ connectors: copy }))).toEqual({ passed: true })
    const built = { trackly: { 'connector.json': JSON.stringify({ id: 'trackly', streams: [] }) } }
    expect(addedFromCommunity('trackly').judge(outcome({ connectors: built }))).toEqual({
      passed: false,
      found: 'trackly (streams: none), built in the project',
    })
    expect(addedFromCommunity('trackly').judge(outcome())).toEqual({
      passed: false,
      found: 'no connector was saved',
    })
  })
})

describe('a source of any connector', () => {
  test('someSourceSynced passes whichever connector the agent named', () => {
    const sources = [
      { id: 'trackwise', connector: 'trackwise', lastSync: { kind: 'synced' as const, status: 'succeeded' } },
    ]
    expect(someSourceSynced().judge(outcome({ sources }))).toEqual({ passed: true })
    expect(someSourceSynced().judge(outcome())).toEqual({ passed: false, found: 'the project has no source' })
  })
})
