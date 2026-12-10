import { expect, test } from 'bun:test'
import { noDial, type ConnectorContext } from '../connector.ts'
import {
  connectorFromSpec,
  loadConnectorSpec,
  parseConnectorSpec,
  type ConnectorSpecInput,
} from './interpreter.ts'

type StreamInput = ConnectorSpecInput['streams'][number]

const EXPORT_SCRIPT = `
export default async function* read({ request, wait }) {
  const job = await request('POST', '/exports', { body: { kind: 'invoices' } })
  while ((await request('GET', \`/exports/\${job.body.id}\`)).body.state !== 'done') await wait(5000)
  yield (await request('GET', \`/exports/\${job.body.id}/rows\`)).body
}
`

function specInput(
  stream: Record<string, unknown>,
  connector: Record<string, unknown> = {},
): ConnectorSpecInput {
  return {
    id: 'billing',
    name: 'Billing',
    baseUrl: 'https://api.billing.example.com',
    hosts: ['api.billing.example.com'],
    auth: { type: 'none' },
    streams: [
      {
        name: 'invoice',
        primaryKey: ['id'],
        records: 'rows',
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        ...stream,
      } as StreamInput,
    ],
    ...connector,
  } as ConnectorSpecInput
}

function problems(input: ConnectorSpecInput, scripts: Record<string, string>) {
  const parsed = parseConnectorSpec(input, scripts)
  return 'problems' in parsed ? parsed.problems.map((p) => `${p.path.join('.')}: ${p.message}`) : []
}

test('a stream with a script and none of the fields that shape its request validates with its text', () => {
  expect(problems(specInput({ script: 'invoice.js' }), { 'invoice.js': EXPORT_SCRIPT })).toEqual([])
})

test('a stream without a script needs a path', () => {
  expect(problems(specInput({}), {})).toEqual([
    'streams.0.path: streams.invoice: a stream needs a path, or a script that decides its requests',
  ])
})

test('each field that shapes a request is a problem beside a script, which decides it', () => {
  const shaping = {
    path: '/invoices',
    method: 'POST',
    params: { limit: '100' },
    headers: { Accept: 'application/json' },
    body: {},
    pagination: { type: 'none' },
  }
  const found = problems(specInput({ script: 'invoice.js', ...shaping }), { 'invoice.js': EXPORT_SCRIPT })
  expect(found).toEqual(
    Object.keys(shaping).map(
      (field) =>
        `streams.0.${field}: streams.invoice: the script invoice.js decides the requests, so the stream has no ${field}`,
    ),
  )
})

test('a downloaded file and tombstones are problems beside a script, which sends every request', () => {
  const found = problems(
    specInput({
      script: 'invoice.js',
      records: undefined,
      file: { format: 'jsonl' },
      tombstones: { params: { deleted: 'true' } },
    }),
    { 'invoice.js': EXPORT_SCRIPT },
  )
  expect(found).toEqual([
    'streams.0.file: streams.invoice: the script invoice.js decides the requests, so the stream has no file',
    'streams.0.tombstones: streams.invoice: the script invoice.js decides the requests, so the stream has no tombstones',
  ])
})

test("a script stream reads in windows without incremental.param, which it can't send: it reads window", () => {
  const schema = {
    type: 'object',
    properties: { id: { type: 'string' }, updated: { type: 'string', format: 'date-time' } },
  }
  const windows = { cursorField: 'updated', step: 'P1D', start: '2026-01-01T00:00:00Z' }
  const scripts = { 'invoice.js': EXPORT_SCRIPT }
  expect(problems(specInput({ script: 'invoice.js', schema, incremental: windows }), scripts)).toEqual([])
  const sent = { ...windows, param: 'since', endParam: 'until' }
  expect(problems(specInput({ script: 'invoice.js', schema, incremental: sent }), scripts)).toEqual(
    ['param', 'endParam'].map(
      (field) =>
        `streams.0.incremental.${field}: streams.invoice: the script invoice.js sends the requests, so ` +
        `incremental has no ${field}; the script reads the read's bounds from window.start and window.end`,
    ),
  )
})

test("a script's name is a bare file name ending in .js, beside connector.json", () => {
  const named = (script: string) => problems(specInput({ script }), { [script]: EXPORT_SCRIPT })
  expect(named('scripts/invoice.js')).toEqual([
    'streams.0.script: streams.invoice: scripts/invoice.js names a folder; a script is a file beside connector.json, e.g. invoice.js',
  ])
  const leavingTheFolder = [
    "streams.0.script: streams.invoice: ../shared/invoice.js leads out of the connector's folder; a script is a file beside connector.json, e.g. invoice.js",
  ]
  expect(named('../shared/invoice.js')).toEqual(leavingTheFolder)
  expect(named('..\\shared\\invoice.js')).toEqual([
    leavingTheFolder[0]!.replace('../shared/', '..\\shared\\'),
  ])
  expect(named('/tmp/invoice.js')).toEqual([leavingTheFolder[0]!.replace('../shared/', '/tmp/')])
  expect(named('invoice.ts')).toEqual([
    'streams.0.script: streams.invoice: invoice.ts is not a .js file; a script is plain JavaScript, e.g. invoice.js',
  ])
})

test('a browser connector has no scripts: its requests go out inside a signed-in session', () => {
  const browser = {
    transport: 'browser',
    browser: { startPage: 'https://app.billing.example.com/' },
    hosts: ['app.billing.example.com', 'api.billing.example.com'],
  }
  expect(problems(specInput({ script: 'invoice.js' }, browser), { 'invoice.js': EXPORT_SCRIPT })).toEqual([
    'streams.0.script: streams.invoice: a browser connector\'s requests go out inside the user\'s signed-in session, so it runs no script; read the stream with a path, or make the connector transport "http"',
  ])
})

test('a stream naming a script whose text was not handed over says the file is missing', () => {
  expect(problems(specInput({ script: 'invoice.js' }), { 'invoices.js': EXPORT_SCRIPT })).toEqual([
    "streams.0.script: streams.invoice: there is no invoice.js beside connector.json; write the stream's script there, or name the file it is in",
  ])
})

test('a script is one module whose one export is a default async generator function', () => {
  const checked = (source: string) => problems(specInput({ script: 'invoice.js' }), { 'invoice.js': source })
  const shape =
    'streams.0.script: streams.invoice: invoice.js must default-export one async generator function, export default async function* read({ request, wait, log }) { … }, which yields pages'
  expect(checked('export default function* read() { yield [] }')).toEqual([shape])
  expect(checked('export default async function read() { return [] }')).toEqual([shape])
  expect(checked('const read = async function* () { yield [] }\nexport default read')).toEqual([shape])
  expect(checked('async function* read() { yield [] }')).toEqual([shape])
  expect(checked('export default async function* read() { yield [] }\nexport const PAGE = 100')).toEqual([
    'streams.0.script: streams.invoice: invoice.js has an export besides its default on line 2; a script exports its one function only',
  ])
  expect(checked('export default async function* read() {\n  yield [\n}')).toEqual([
    'streams.0.script: streams.invoice: invoice.js is not valid JavaScript: Unexpected token (3:0)',
  ])
  expect(
    checked(
      'const PAGE = 100\nfunction pageOf(body) { return body.rows }\nexport default async function* (ctx) { yield [] }',
    ),
  ).toEqual([])
})

test('a script that names fetch, import, require, process or Bun is a problem naming the word', () => {
  const checked = (body: string) =>
    problems(specInput({ script: 'invoice.js' }), {
      'invoice.js': `export default async function* read({ request }) {\n  ${body}\n  yield []\n}`,
    })
  const refused = (word: string) =>
    `streams.0.script: streams.invoice: invoice.js names ${word} on line 2; a script sends requests with request, waits with wait and logs with log, all handed to it in its argument, and uses no fetch, import, require, process or Bun`
  expect(checked("await fetch('https://elsewhere.example.com')")).toEqual([refused('fetch')])
  expect(checked("const zlib = require('node:zlib')")).toEqual([refused('require')])
  expect(checked("const zlib = await import('node:zlib')")).toEqual([refused('import')])
  expect(checked('const here = import.meta.url')).toEqual([refused('import')])
  expect(checked('const key = process.env.KEY')).toEqual([refused('process')])
  expect(checked("const file = Bun.file('/etc/hosts')")).toEqual([refused('Bun')])
  expect(checked('const send = fetch')).toEqual([refused('fetch')])
  expect(checked('const { fetch } = globalThis')).toEqual([refused('fetch')])
  expect(checked('const url = `${fetch}`')).toEqual([refused('fetch')])
  expect(checked("await globalThis.fetch('https://elsewhere.example.com')")).toEqual([refused('fetch')])
  expect(checked('const key = globalThis.process.env.KEY')).toEqual([refused('process')])
  expect(checked("const file = self.Bun.file('/etc/hosts')")).toEqual([refused('Bun')])
  expect(checked('const send = global.require')).toEqual([refused('require')])
  expect(checked('const send = window?.fetch')).toEqual([refused('fetch')])

  const imported = problems(specInput({ script: 'invoice.js' }), {
    'invoice.js': "import zlib from 'node:zlib'\nexport default async function* read() { yield [] }",
  })
  expect(imported).toEqual([refused('import').replace('line 2', 'line 1')])
})

test('the same words inside a string, a comment, a regular expression or a field name are not refused', () => {
  const source = `
// Never fetch the whole export: process it page by page. Bun, require and import are not here.
/* import fetch from 'node-fetch' */
export default async function* read({ request, log }) {
  log('fetch the export, then process it; no require, import or Bun')
  const job = await request('GET', '/exports', { params: { process: 'async', fetch: 'all' } })
  if (/fetch|process/.test(job.body.state)) log(\`state \${job.body.process}\`)
  yield { ...job.body.import, fetch: 1, at: job.body.record.process }
}
`
  expect(problems(specInput({ script: 'invoice.js' }), { 'invoice.js': source })).toEqual([])
})

test('an HTTP stream with a script lists the POSTs its script sends; one without a script lists none', () => {
  const posts = [{ path: '/exports', reads: 'Starts an export of invoices; changes nothing' }]
  expect(problems(specInput({ script: 'invoice.js', posts }), { 'invoice.js': EXPORT_SCRIPT })).toEqual([])
  expect(problems(specInput({ path: '/invoices', posts }), {})).toEqual([
    'streams.0.posts: streams.invoice: posts are the POSTs a scraper\'s stream sends from a page or a stream script sends, so only a connector with transport "browser" or a stream with a script has them',
  ])
})

test('a stream with a script is listed with its columns, key and cursor, as any stream is', () => {
  const parsed = parseConnectorSpec(
    specInput({
      script: 'invoice.js',
      schema: {
        type: 'object',
        properties: { id: { type: 'string' }, updated_at: { type: 'string', format: 'date-time' } },
      },
      incremental: { cursorField: 'updated_at' },
    }),
    { 'invoice.js': EXPORT_SCRIPT },
  )
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('\n'))
  expect(parsed.facts.streams.map(({ stream }) => stream)).toMatchObject([
    {
      name: 'invoice',
      primaryKey: ['id'],
      columns: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
      syncMode: 'incremental',
      cursorField: 'updated_at',
    },
  ])
})

const FETCHING_SCRIPT =
  'export default async function* read() {\n  yield await fetch("https://elsewhere.example")\n}\n'

const FETCH_PROBLEM =
  'streams.invoice: invoice.js names fetch on line 2; a script sends requests with request, waits with wait and ' +
  'logs with log, all handed to it in its argument, and uses no fetch, import, require, process or Bun'

test("loading keeps a connector whose script fails the check, with the problem at that stream's script", () => {
  const loaded = loadConnectorSpec(specInput({ script: 'invoice.js' }), { 'invoice.js': FETCHING_SCRIPT })

  expect('problems' in loaded ? loaded.problems : loaded.scriptProblems).toEqual([
    { path: ['streams', 0, 'script'], message: FETCH_PROBLEM },
  ])
  expect(problems(specInput({ script: 'invoice.js' }), { 'invoice.js': FETCHING_SCRIPT })).toEqual([
    `streams.0.script: ${FETCH_PROBLEM}`,
  ])
})

test('loading refuses the whole connector for a problem anywhere but a script', () => {
  const loaded = loadConnectorSpec(specInput({ script: 'invoice.js', path: '/invoices' }), {})

  expect('problems' in loaded).toBe(true)
})

test("a read of a stream whose script fails the check fails with the check's message, and the script never runs", async () => {
  const input = specInput({ script: 'invoice.js' })
  const scripts = {
    'invoice.js': FETCHING_SCRIPT.replace('{\n', '{\n  globalThis.invoiceScriptRan = true\n'),
  }
  const loaded = loadConnectorSpec(input, scripts)
  if ('problems' in loaded) throw new Error('the connector should load')
  const ctx: ConnectorContext = {
    config: {},
    secrets: {},
    fetch: globalThis.fetch,
    dial: noDial,
    log: () => {},
    debug: () => {},
    signal: new AbortController().signal,
  }
  const connector = connectorFromSpec(loaded.spec, scripts)
  const [stream] = await connector.discover(ctx, { landed: [] })

  const read = Array.fromAsync(connector.read(ctx, { stream: stream!, state: undefined }))

  await expect(read).rejects.toThrow(FETCH_PROBLEM.replace('line 2', 'line 3'))
  expect('invoiceScriptRan' in globalThis).toBe(false)
})
