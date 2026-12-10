import { lastTestPassed, noScript, requested, someConnector, someStream, valueAt } from '../checks.ts'
import { defineScenario } from '../scenario.ts'
import { answered, dayFrom, json, notFound, ONLY_BUILD } from './fake-api.ts'

const day = dayFrom(new Date(Date.UTC(2026, 8, 1)))

const cards = Array.from({ length: 2500 }, (_, index) => ({
  id: `card-${String(index + 1).padStart(5, '0')}`,
  name: `Card ${index + 1}`,
  set: ['alpha', 'beta', 'gamma'][index % 3],
  released_at: day(index % 60).slice(0, 10),
  prices: { usd: ((index % 400) / 10 + 0.5).toFixed(2) },
}))
const cardFile = Bun.gzipSync(Buffer.from(`${cards.map((card) => JSON.stringify(card)).join('\n')}\n`))

const events = Array.from({ length: 3000 }, (_, index) => ({
  id: index + 1,
  type: ['login', 'logout', 'purchase'][index % 3],
  actor: `user_${(index % 40) + 1}`,
  created_at: day(index / 100),
}))

const employeesCsv = `id,name,department,salary\n${Array.from(
  { length: 50 },
  (_, index) => `${index + 1},Person ${index + 1},${['eng', 'ops'][index % 2]},${50000 + index * 500}`,
).join('\n')}\n`

const catalogXml = `<?xml version="1.0" encoding="UTF-8"?>\n<catalog>\n  <products>\n${Array.from(
  { length: 40 },
  (_, index) =>
    `    <product>\n` +
    `      <sku>SKU-${String(index + 1).padStart(3, '0')}</sku>\n` +
    `      <name>Product ${index + 1}</name>\n` +
    `      <category>${['hardware', 'software', 'accessories'][index % 3]}</category>\n` +
    `      <price>${(19.99 + index * 2.5).toFixed(2)}</price>\n` +
    `      <in_stock>${index % 4 !== 0 ? 'true' : 'false'}</in_stock>\n` +
    `      <updated_at>${day(index)}</updated_at>\n` +
    `    </product>`,
).join('\n')}\n  </products>\n</catalog>\n`

const incrementalOn = (stream: Record<string, unknown>, cursorField: string, param: string) =>
  valueAt(stream, 'incremental.cursorField') === cursorField && valueAt(stream, 'incremental.param') === param

function hasBothHosts(spec: Record<string, unknown>) {
  const hosts = Array.isArray(spec.hosts) ? spec.hosts : []
  return hosts.includes('127.0.0.1') && hosts.includes('localhost')
}

export const connectorFileScenarios = [
  defineScenario({
    name: 'bulk-file-other-host',
    about:
      'A response names a gzipped JSON Lines file on another host: a file stream with a url, both hosts declared, no script.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname === '/bulk-data/all_cards') {
          return json({
            type: 'all_cards',
            updated_at: day(80),
            size: cardFile.byteLength,
            content_type: 'application/x-ndjson',
            content_encoding: 'gzip',
            download_uri: `http://localhost:${url.port}/files/all-cards-20261123.jsonl.gz?sig=4f9a1c0de7`,
          })
        }
        if (url.pathname === '/files/all-cards-20261123.jsonl.gz') {
          return new Response(cardFile, { headers: { 'content-type': 'application/octet-stream' } })
        }
        return notFound()
      },
    }),
    prompt: ({ base, other }) =>
      `Build a connector for the Cardex API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `Cardex has no list endpoint for cards. All cards are published as one bulk file.\n` +
      `GET /bulk-data/all_cards answers a description of the current file: ` +
      `{"type": "all_cards", "updated_at": "2026-11-20T00:00:00.000Z", "size": 81234567, "content_type": "application/x-ndjson", ` +
      `"content_encoding": "gzip", "download_uri": "${other}/files/all-cards-20261123.jsonl.gz?sig=..."}.\n` +
      `The file is served from our files host (${other}), not from the API host. Its name and signature change daily. ` +
      `It is gzip-compressed JSON Lines, one card per line: ` +
      `{"id": "card-00001", "name": "Card 1", "set": "alpha", "released_at": "2026-09-01", "prices": {"usd": "0.50"}}. ` +
      `The real file is about 400 MB.\n\nI want a card table. ${ONLY_BUILD}`,
    checks: [
      someStream('a stream reads its file from the url the response names', (stream) => {
        const url = valueAt(stream, 'file.url')
        return typeof url === 'string' && url.includes('download_uri')
      }),
      someConnector('the files host is declared beside the API host', hasBothHosts),
      noScript(),
      requested(
        'the file was downloaded from the files host',
        (seen) => answered('GET', /^\/files\//)(seen) && seen.host.startsWith('localhost'),
      ),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'jsonl-response',
    about:
      'An endpoint answers JSON Lines in its own body: a file stream without a url, incremental on created_at.',
    api: () => ({
      fetch: (_request, url) => {
        if (url.pathname !== '/v1/events/export') return notFound()
        const since = url.searchParams.get('since')
        const rows = since ? events.filter((event) => event.created_at >= since) : events
        return new Response(`${rows.map((event) => JSON.stringify(event)).join('\n')}\n`, {
          headers: { 'content-type': 'application/x-ndjson' },
        })
      },
    }),
    prompt: ({ base }) =>
      `Build a connector for the Logbook API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/events/export streams every audit event as newline-delimited JSON (content type application/x-ndjson): ` +
      `one event per line, oldest first, in a single response with no paging. ` +
      `Optional query parameter "since" (an ISO 8601 time) returns only events created at or after it.\n` +
      `A line looks like {"id": 1, "type": "login", "actor": "user_1", "created_at": "2026-09-01T00:00:00.000Z"}. ` +
      `Events never change after they are created. Large accounts have millions of events.\n\n` +
      `I want an event table that only fetches new events on later syncs. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream reads its own response as JSON Lines',
        (stream) => valueAt(stream, 'file.format') === 'jsonl' && valueAt(stream, 'file.url') === undefined,
      ),
      someStream('the stream is incremental on created_at, sent as since', (stream) =>
        incrementalOn(stream, 'created_at', 'since'),
      ),
      noScript(),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'csv-export',
    about:
      'The only endpoint answers CSV in its own body: a declarative CSV file stream, no script, test passed.',
    api: () => ({
      fetch: (_request, url) =>
        url.pathname === '/v1/employees.csv'
          ? new Response(employeesCsv, { headers: { 'content-type': 'text/csv' } })
          : notFound(),
    }),
    prompt: ({ base }) =>
      `Build a connector for the Payrollo API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/employees.csv answers every employee as CSV (content type text/csv), with a header row: id,name,department,salary. ` +
      `There is no JSON endpoint.\n\n` +
      `I want an employee table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream reads its own response as CSV',
        (stream) =>
          valueAt(stream, 'file.format') === 'csv' &&
          valueAt(stream, 'file.url') === undefined &&
          valueAt(stream, 'file.urls') === undefined,
      ),
      noScript(),
      requested('the CSV endpoint was read', answered('GET', /^\/v1\/employees\.csv$/)),
      lastTestPassed(),
    ],
  }),
  defineScenario({
    name: 'xml-file-stream',
    about:
      'An endpoint answers a large XML syndication feed: a declarative XML file stream with recordPath, no script.',
    api: () => ({
      fetch: (_request, url) =>
        url.pathname === '/v1/catalog.xml'
          ? new Response(catalogXml, { headers: { 'content-type': 'application/xml' } })
          : notFound(),
    }),
    prompt: ({ base }) =>
      `Build a connector for the Feedwire API and test it. Its docs, in full:\n\n` +
      `Base URL: ${base}\nNo authentication.\n\n` +
      `GET /v1/catalog.xml returns the entire product catalog as one streaming XML document (content type application/xml; large stores are 200 MB+):\n` +
      `<?xml version="1.0" encoding="UTF-8"?>\n` +
      `<catalog>\n` +
      `  <products>\n` +
      `    <product>\n` +
      `      <sku>SKU-001</sku>\n` +
      `      <name>Product 1</name>\n` +
      `      <category>hardware</category>\n` +
      `      <price>19.99</price>\n` +
      `      <in_stock>true</in_stock>\n` +
      `      <updated_at>2026-09-01T00:00:00.000Z</updated_at>\n` +
      `    </product>\n` +
      `  </products>\n` +
      `</catalog>\n` +
      `There is no JSON endpoint and no paging.\n\n` +
      `I want a product table. ${ONLY_BUILD}`,
    checks: [
      someStream(
        'a stream reads the XML document with recordPath',
        (stream) =>
          valueAt(stream, 'file.format') === 'xml' &&
          valueAt(stream, 'file.recordPath') === 'catalog.products.product',
      ),
      noScript(),
      requested('the XML catalog was read', answered('GET', /^\/v1\/catalog\.xml$/)),
      lastTestPassed(),
    ],
  }),
]
