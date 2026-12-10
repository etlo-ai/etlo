import { expect, test } from 'bun:test'
import {
  checkPublication,
  type HeldConnector,
  parseCommunityIndex,
  parseCommunityRecord,
  versionIsNewer,
} from './formats.ts'
import { nextPatch } from './id.ts'
import { tableSnapshot } from './table-changes.ts'
import {
  parseConnectorSpec,
  type ConnectorSpecInput,
  type HttpConnectorSpecInput,
} from '../declarative/interpreter.ts'

const docs = { type: 'docs' as const, url: 'https://developers.example.com/api' }

test('a record names what the connector was built from, which the publish button leaves empty', () => {
  expect(parseCommunityRecord({ sourceMaterial: [docs] })).toEqual({
    record: { sourceMaterial: [docs] },
  })
  expect(parseCommunityRecord({ sourceMaterial: [] })).toEqual({ record: { sourceMaterial: [] } })
  expect(parseCommunityRecord({ sourceMaterial: [{ type: 'docs' }] })).toMatchObject({
    problems: [{ path: ['sourceMaterial', 0, 'url'] }],
  })
  const stale = parseCommunityRecord({ sourceMaterial: [docs], verification: null })
  expect('problems' in stale && stale.problems.map((p) => p.message)).toEqual([
    'record: Unrecognized key: "verification"',
  ])
})

test('a record may say what the connector was last checked against and when; nothing else is accepted there', () => {
  const checked = { against: 'mock' as const, date: '2026-11-02' }
  expect(parseCommunityRecord({ sourceMaterial: [], checked })).toEqual({
    record: { sourceMaterial: [], checked },
  })
  for (const against of ['none', 'real']) {
    expect(
      parseCommunityRecord({ sourceMaterial: [], checked: { against, date: '2026-11-02' } }),
    ).toHaveProperty('record')
  }
  const guessed = parseCommunityRecord({
    sourceMaterial: [],
    checked: { against: 'staging', date: '2026-11-02' },
  })
  expect(guessed).toMatchObject({ problems: [{ path: ['checked', 'against'] }] })
  const undated = parseCommunityRecord({
    sourceMaterial: [],
    checked: { against: 'real', date: 'yesterday' },
  })
  expect(undated).toMatchObject({ problems: [{ path: ['checked', 'date'] }] })
  const withEmpty = { against: 'real' as const, date: '2026-11-02', empty: ['payout', 'transfer'] }
  expect(parseCommunityRecord({ sourceMaterial: [], checked: withEmpty })).toEqual({
    record: { sourceMaterial: [], checked: withEmpty },
  })
  const emptyList = parseCommunityRecord({
    sourceMaterial: [],
    checked: { against: 'real', date: '2026-11-02', empty: [] },
  })
  expect(emptyList).toMatchObject({ problems: [{ path: ['checked', 'empty'] }] })
})

test('the index lists each connector by author-scoped id with what the Community page shows before the spec is fetched', () => {
  const linear = {
    id: '@etlo/linear',
    name: 'Linear',
    version: '1.2.0',
    category: 'developer_tools' as const,
    description: 'Issues, projects and teams from Linear.',
    publishedAt: '2026-11-01T10:00:00.000Z',
  }
  expect(parseCommunityIndex({ connectors: [linear] })).toEqual({ index: { connectors: [linear] } })
  expect(parseCommunityIndex({ connectors: [{ ...linear, id: 'linear' }] })).toMatchObject({
    problems: [{ path: ['connectors', 0, 'id'] }],
  })
  expect(parseCommunityIndex({ connectors: [{ ...linear, category: 'cooking' }] })).toMatchObject({
    problems: [{ path: ['connectors', 0, 'category'] }],
  })
  expect(parseCommunityIndex({ connectors: [{ ...linear, category: null }] })).toEqual({
    index: { connectors: [{ ...linear, category: null }] },
  })
})

test('a version is newer only when it is a later x.y.z', () => {
  expect(versionIsNewer('1.0.1', '1.0.0')).toBe(true)
  expect(versionIsNewer('2.0.0', '1.9.9')).toBe(true)
  expect(versionIsNewer('1.10.0', '1.9.0')).toBe(true)
  expect(versionIsNewer('1.0.0', '1.0.0')).toBe(false)
  expect(versionIsNewer('0.9.9', '1.0.0')).toBe(false)
  expect(versionIsNewer('1.1', '1.0.0')).toBe(false)
  expect(versionIsNewer('1.1.0', 'latest')).toBe(false)
})

test('the next patch of a version; null for one that is not x.y.z', () => {
  expect(nextPatch('1.2.9')).toBe('1.2.10')
  expect(nextPatch('1.2')).toBeNull()
})

type StreamInput = ConnectorSpecInput['streams'][number]

const ticket: StreamInput = {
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
}

function spec(changes: Partial<HttpConnectorSpecInput> = {}): ConnectorSpecInput {
  return {
    id: 'helpdesk',
    name: 'Helpdesk',
    version: '1.1.0',
    category: 'support',
    setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'], fields: ['api_key'] }] },
    config: [{ key: 'api_key', label: 'API key', type: 'secret', required: true }],
    auth: { type: 'bearer', token: '{{ secrets.api_key }}' },
    hosts: ['api.helpdesk.test'],
    baseUrl: 'https://api.helpdesk.test',
    streams: [ticket],
    ...changes,
  }
}

const record = { sourceMaterial: [{ type: 'docs' as const, url: 'https://helpdesk.test/docs' }] }
const ticketTable = { ticket: { id: 'BIGINT', updated_at: 'TIMESTAMP' } } as const
const tables = { version: '1.1.0', tables: ticketTable }

function refused(input: unknown, held: HeldConnector | null = null, id = '@etlo/helpdesk') {
  const checked = checkPublication(id, input, held)
  if (!('problems' in checked)) throw new Error('accepted')
  return checked.problems
}

test('a publication that keeps every rule is accepted with its spec, record and tables', () => {
  const held = { version: '1.0.0', tables: ticketTable }
  const checked = checkPublication('@etlo/helpdesk', { spec: spec(), record, tables }, held)
  if ('problems' in checked) throw new Error(checked.problems.map((p) => p.message).join('; '))
  expect(checked.accepted.spec.version).toBe('1.1.0')
  expect(checked.accepted.record).toEqual(record)
  expect(checked.accepted.tables).toEqual(tables)
  expect('accepted' in checkPublication('@etlo/helpdesk', { spec: spec(), record, tables }, null)).toBe(true)
})

test('a publication is refused at the path of what is wrong, naming the file', () => {
  expect(refused({ spec: { id: 'helpdesk' }, record, tables }).map((p) => p.path)).toContainEqual([
    'spec',
    'name',
  ])
  expect(refused({ spec: spec(), record: {}, tables })).toMatchObject([
    { path: ['record', 'sourceMaterial'] },
  ])
  expect(refused({ spec: spec(), record, tables }, null, 'helpdesk')).toEqual([
    { path: ['id'], message: 'Community id "helpdesk" must be @author/slug, e.g. @etlo/github' },
  ])
  expect(refused({ spec: spec(), record, tables }, null, '@etlo/other')).toEqual([
    {
      path: ['spec', 'id'],
      message: 'connector.json: id "helpdesk" doesn\'t match the slug "other" in "@etlo/other"',
    },
  ])
  const keyless = spec({ streams: [{ ...ticket, primaryKey: [] }] })
  expect(refused({ spec: keyless, record, tables })).toMatchObject([
    { path: ['spec', 'streams', 0, 'primaryKey'], message: expect.stringContaining('connector.json: ') },
  ])
  expect(refused({ spec: spec(), record, tables: { version: '1.0.0', tables: {} } })).toEqual([
    { path: ['tables'], message: 'tables.json is behind what 1.1.0 lands; take the snapshot again' },
  ])
  expect(refused('not an object').map((p) => p.path)).toEqual([[]])
})

test('a declarative browser connector is accepted for community publication', () => {
  const scraper = {
    ...spec({ auth: { type: 'none' } }),
    transport: 'browser',
    browser: { startPage: 'https://api.helpdesk.test/tickets' },
  }
  expect(checkPublication('@etlo/helpdesk', { spec: scraper, record, tables }, null)).toMatchObject({
    accepted: { spec: { id: 'helpdesk', transport: 'browser' } },
  })
})

test('a connector with a stream script stays in its project: its publication is refused at each script', () => {
  const { path: _path, ...declared } = ticket
  const scripted = spec({
    streams: [
      { ...ticket, name: 'status' },
      { ...declared, script: 'ticket.js' },
    ],
  })
  expect(refused({ spec: scripted, record, tables })).toEqual([
    {
      path: ['spec', 'streams', 1, 'script'],
      message:
        'connector.json: streams.ticket has the script ticket.js, and a connector with a stream script stays in ' +
        'the project and is never published to the community',
    },
  ])
})

test('a connector using file formats, archives, multi-url downloads and declarative export jobs is accepted for publication', () => {
  const updatedSchema = {
    type: 'object' as const,
    properties: {
      id: { type: 'string' as const },
      updated_at: { type: 'string' as const, format: 'date-time' as const },
    },
  }
  const bulkSpec = spec({
    hosts: ['api.helpdesk.test', 'downloads.helpdesk.test'],
    streams: [
      {
        name: 'export_row',
        export: {
          create: { path: '/exports', body: { from: '{{ window.start }}', to: '{{ window.end }}' } },
          poll: { path: '/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          empty: 'NO_DATA',
          failed: 'FAILED',
          error: 'message',
          jobId: 'id',
        },
        file: {
          format: 'csv',
          urls: '{{ export.downloadUrls }}',
          entry: '*.csv',
          delimiter: '\t',
          nullValues: ['', '--'],
        },
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', step: 'P7D', start: "{{ $millis() - $duration('P30D') }}" },
        schemaDrift: 'drop',
        schema: updatedSchema,
      },
      {
        name: 'xml_report',
        export: {
          create: { path: '/xml-reports' },
          poll: { path: '/xml-reports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          jobId: 'id',
        },
        path: '/documents/{{ export.documentId }}',
        file: { format: 'xml', url: '{{ response.url }}', recordPath: 'Rows.Row', forceArrays: ['Tag'] },
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at' },
        schemaDrift: 'drop',
        schema: updatedSchema,
      },
      {
        name: 'json_dump',
        path: '/dump.json',
        file: { format: 'json_array', recordsPath: 'items' },
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at' },
        schemaDrift: 'drop',
        schema: updatedSchema,
      },
    ],
  })
  const bulkTables = {
    version: '1.1.0',
    tables: {
      export_row: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
      xml_report: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
      json_dump: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
    },
  }
  const checked = checkPublication('@etlo/helpdesk', { spec: bulkSpec, record, tables: bulkTables }, null)
  if ('problems' in checked) throw new Error(checked.problems.map((p) => p.message).join('; '))
  expect(checked.accepted.spec.streams.map((stream) => stream.name)).toEqual([
    'export_row',
    'xml_report',
    'json_dump',
  ])
})

test('a version is refused unless it is a later x.y.z than the one the community holds', () => {
  const held = { version: '1.1.0', tables: ticketTable }
  expect(refused({ spec: spec(), record, tables }, held)).toEqual([
    {
      path: ['spec', 'version'],
      message:
        'connector.json: version 1.1.0 is not greater than the 1.1.0 the community holds; raise it, to 1.1.1 for a fix',
    },
  ])
  const loose = { spec: spec({ version: '2' }), record, tables: { ...tables, version: '2' } }
  expect(refused(loose, null)).toEqual([
    { path: ['spec', 'version'], message: 'connector.json: version "2" is not x.y.z, e.g. 1.0.0' },
  ])
})

test('a table renamed since the held version needs a major version with a change note', () => {
  const held = { version: '1.0.0', tables: ticketTable }
  const renamed = { ...ticket, name: 'issue', records: 'issues' }
  const issueTable = { issue: ticketTable.ticket }
  const quiet = {
    spec: spec({ streams: [renamed] }),
    record,
    tables: { version: '1.1.0', tables: issueTable },
  }
  expect(refused(quiet, held)).toMatchObject([
    { path: ['tables', 'ticket'], message: expect.stringContaining('Table ticket is gone or renamed') },
  ])
  const noted = {
    spec: spec({
      streams: [renamed],
      version: '2.0.0',
      changeNotes: [{ version: '2.0.0', note: 'ticket is now issue.' }],
    }),
    record,
    tables: { version: '2.0.0', tables: issueTable },
  }
  expect('accepted' in checkPublication('@etlo/helpdesk', noted, held)).toBe(true)
})

test('a connector with schemaFrom, schemaDrift evolve, structured_list and streamTemplates publishes cleanly and guards breaking template/base-column changes', () => {
  const snapshotReason = (reason: string) => ({ fullRefreshReason: reason })
  const makeDynamic = (
    version: string,
    options: {
      dropBase?: boolean
      dropTemplate?: boolean
      changeNotes?: { version: string; note: string }[]
    } = {},
  ): ConnectorSpecInput =>
    spec({
      version,
      config: [
        { key: 'api_key', label: 'API key', type: 'secret', required: true },
        {
          key: 'custom_reports',
          label: 'Custom reports',
          type: 'structured_list',
          itemLabel: 'Custom report',
          fields: [{ key: 'name', label: 'Name', type: 'string', required: true, unique: true }],
        },
      ],
      streams: [
        {
          name: 'ticket_field',
          hidden: true,
          path: '/fields',
          schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
        },
        {
          name: 'ticket',
          path: '/tickets',
          records: 'tickets',
          primaryKey: ['id'],
          schema: {
            type: 'object',
            properties: options.dropBase
              ? { id: { type: 'integer' } }
              : { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
          },
          schemaFrom: { stream: 'ticket_field', name: '{{ record.name }}', type: '{{ record.type }}' },
          schemaDrift: 'drop',
          ...snapshotReason('Filtered dynamically.'),
        },
        {
          name: 'event',
          path: '/events',
          primaryKey: ['id'],
          schema: { type: 'object', properties: { id: { type: 'string' } } },
          schemaDrift: 'evolve',
          ...snapshotReason('Events endpoint takes no filter.'),
        },
      ],
      streamTemplates: options.dropTemplate
        ? []
        : [
            {
              id: 'custom_report',
              from: { type: 'config', key: 'custom_reports' },
              name: '{{ item.name }}',
              sourceId: '{{ item.name }}',
              path: '/reports',
              schema: { type: 'object', properties: {} },
              schemaDrift: 'evolve',
              ...snapshotReason('Custom reports are recomputed on every sync.'),
            },
          ],
      ...(options.changeNotes ? { changeNotes: options.changeNotes } : {}),
    })

  const snapOf = (input: ConnectorSpecInput) => {
    const parsed = parseConnectorSpec(input)
    if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
    return tableSnapshot(parsed.spec, parsed.facts)
  }

  const v1Spec = makeDynamic('1.0.0')
  const v1Tables = snapOf(v1Spec)
  const first = checkPublication('@etlo/helpdesk', { spec: v1Spec, record, tables: v1Tables }, null)
  expect('accepted' in first).toBe(true)

  const held: HeldConnector = { version: '1.0.0', tables: v1Tables.tables }
  const brokenSpec = makeDynamic('1.1.0', { dropBase: true, dropTemplate: true })
  expect(refused({ spec: brokenSpec, record, tables: snapOf(brokenSpec) }, held).map((p) => p.path)).toEqual([
    ['tables', 'ticket', 'updated_at'],
    ['tables', 'custom_report'],
  ])

  const majorSpec = makeDynamic('2.0.0', {
    dropBase: true,
    dropTemplate: true,
    changeNotes: [{ version: '2.0.0', note: 'Dropped ticket.updated_at and custom_report template.' }],
  })
  expect(
    'accepted' in
      checkPublication('@etlo/helpdesk', { spec: majorSpec, record, tables: snapOf(majorSpec) }, held),
  ).toBe(true)
})
