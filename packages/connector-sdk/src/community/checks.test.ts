import { expect, test } from 'bun:test'
import { communityProblems } from './checks.ts'
import {
  parseConnectorSpec,
  type ConnectorSpecInput,
  type HttpConnectorSpecInput,
  type StreamScripts,
} from '../declarative/interpreter.ts'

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

function problems(input: ConnectorSpecInput, scripts: StreamScripts = {}) {
  const parsed = parseConnectorSpec(input, scripts)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return communityProblems(parsed.spec, parsed.facts)
}

const paths = (input: ConnectorSpecInput) => problems(input).map((p) => p.path)

test('a spec that keeps every community rule has no problems', () => {
  expect(problems(spec())).toEqual([])
})

test('a stream with a script meets the same rules as any stream', () => {
  const { path: _path, ...declared } = ticket
  const scripted = { ...declared, incremental: { cursorField: 'updated_at' }, script: 'ticket.js' }
  const scripts = { 'ticket.js': 'export default async function* read({ request }) { yield [] }' }
  expect(problems(spec({ streams: [scripted] }), scripts)).toEqual([])
  const { schemaDrift: _drift, ...undeclared } = scripted
  expect(problems(spec({ streams: [undeclared] }), scripts).map((p) => p.path)).toEqual([
    ['streams', 0, 'schemaDrift'],
  ])
})

const status: StreamInput = {
  name: 'status',
  path: '/statuses',
  records: 'statuses',
  primaryKey: ['id'],
  schema: { type: 'object', properties: { id: { type: 'integer' }, label: { type: 'string' } } },
  fullRefreshReason: 'The statuses endpoint takes no updated-since filter.',
  schemaDrift: 'keep',
}

test('a stream without an incremental cursor states why it is read in full', () => {
  expect(problems(spec({ streams: [ticket, status] }))).toEqual([])
  const { fullRefreshReason: _, ...unstated } = status
  expect(paths(spec({ streams: [ticket, unstated] }))).toEqual([['streams', 1, 'fullRefreshReason']])
})

test('every synced stream states what a sync does with fields and values its schema does not hold', () => {
  const { schemaDrift: _, ...unstated } = status
  expect(problems(spec({ streams: [ticket, unstated] }))).toEqual([
    {
      path: ['streams', 1, 'schemaDrift'],
      message:
        "streams.status: set schemaDrift (keep, drop, fail or evolve), so what a sync does with fields the schema doesn't " +
        'list and values that drift from their type is a choice, not a default',
    },
  ])
})

test('every synced stream has a primary key', () => {
  const keyless = { ...status, primaryKey: [] }
  expect(paths(spec({ streams: [ticket, keyless] }))).toEqual([['streams', 1, 'primaryKey']])
})

test('every table is named in the singular, child tables included', () => {
  const tags = { type: 'array' as const, items: { type: 'string' as const } }
  const properties = { ...status.schema.properties, tags }
  const plural = { ...status, name: 'categories', schema: { type: 'object' as const, properties } }
  expect(paths(spec({ streams: [ticket, plural] }))).toEqual([
    ['streams', 1, 'name'],
    ['streams', 1, 'schema', 'properties', 'tags', 'singular'],
  ])
  const singular = {
    ...plural,
    name: 'category',
    schema: { type: 'object' as const, properties: { ...properties, tags: { ...tags, singular: 'tag' } } },
  }
  expect(problems(spec({ streams: [ticket, status, singular] }))).toEqual([])
  const singularEndingInS = [
    { ...status, name: 'address' },
    { ...status, name: 'customer_status' },
    { ...status, name: 'analysis' },
  ]
  expect(problems(spec({ streams: [ticket, ...singularEndingInS] }))).toEqual([])
})

test('a connector has setup steps', () => {
  const { setup: _, ...unguided } = spec()
  expect(paths(unguided)).toEqual([['setup']])
})

test('every secret is entered inside the setup step that creates it', () => {
  const unplaced = spec({ setup: { steps: [{ title: 'Create an API key', path: ['Settings', 'API'] }] } })
  expect(problems(unplaced).map((p) => p.message)).toEqual([
    'setup: no step shows the secret "api_key"; add it to the fields of the step that creates it',
  ])
})

test('the description is one short sentence', () => {
  const caveats =
    'Tickets from Helpdesk. Incremental reads do not detect deletions, use a two-hour lookback, and fall back to a full read when ordering is inconsistent.'
  expect(paths(spec({ description: caveats }))).toEqual([['description']])
})

test('a connector has a category', () => {
  const { category: _, ...uncategorized } = spec()
  expect(paths(uncategorized)).toEqual([['category']])
})

test("a stream's schema lists the properties that become its columns, which validation already holds every spec to", () => {
  const shapeless = { ...status, primaryKey: [], schema: { type: 'object' as const, properties: {} } }
  const parsed = parseConnectorSpec(spec({ streams: [ticket, shapeless] }))
  if (!('problems' in parsed)) throw new Error('a stream without properties validated')
  expect(parsed.problems.map((p) => p.path)).toEqual([['streams', 1, 'schema', 'properties']])
})

test('file streams (csv, xml, json_array, zip entry, multi-url) and declarative export jobs pass community checks', () => {
  const updatedSchema = {
    type: 'object' as const,
    properties: {
      id: { type: 'string' as const },
      updated_at: { type: 'string' as const, format: 'date-time' as const },
    },
  }
  const streams: StreamInput[] = [
    {
      name: 'csv_shard',
      path: '/exports/csv',
      file: {
        format: 'csv',
        urls: '{{ response.files }}',
        entry: '*.tsv',
        delimiter: '\t',
        skipRows: 1,
        nullValues: ['', '--'],
      },
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at' },
      schemaDrift: 'drop',
      schema: updatedSchema,
    },
    {
      name: 'xml_feed',
      path: '/feeds/orders.xml',
      file: { format: 'xml', recordPath: 'Orders.Order', forceArrays: ['Item'] },
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at' },
      schemaDrift: 'keep',
      schema: updatedSchema,
    },
    {
      name: 'json_bulk',
      path: '/bulk/events.json',
      file: { format: 'json_array', recordsPath: 'results' },
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at' },
      schemaDrift: 'drop',
      schema: updatedSchema,
    },
    {
      name: 'two_step_export',
      export: {
        create: { path: '/reports', body: { from: '{{ window.start }}', to: '{{ window.end }}' } },
        poll: { path: '/reports/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        empty: 'NO_DATA',
        failed: 'FAILED',
        error: 'error',
        jobId: 'id',
      },
      file: { format: 'csv', urls: '{{ export.downloadUrls }}', entry: '*.csv' },
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at', step: 'P7D', start: "{{ $millis() - $duration('P30D') }}" },
      schemaDrift: 'drop',
      schema: updatedSchema,
    },
    {
      name: 'three_step_export',
      export: {
        create: { path: '/documents/jobs' },
        poll: { path: '/documents/jobs/{{ job.id }}' },
        status: 'status',
        done: 'DONE',
        emptyOnMissingUrl: true,
        jobId: 'id',
      },
      path: '/documents/{{ export.documentId }}',
      file: { format: 'xml', url: '{{ response.url }}', recordPath: 'Report.Row' },
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at' },
      schemaDrift: 'drop',
      schema: updatedSchema,
    },
    {
      name: 'paged_export',
      export: {
        create: { path: '/queries', body: { kind: 'all' } },
        poll: { path: '/queries/{{ job.id }}' },
        status: 'state',
        done: 'SUCCEEDED',
        jobId: 'id',
      },
      path: '/queries/{{ export.id }}/rows',
      records: 'rows',
      pagination: { type: 'cursor', path: 'next', param: 'cursor' },
      primaryKey: ['id'],
      incremental: { cursorField: 'updated_at' },
      schemaDrift: 'drop',
      schema: updatedSchema,
    },
  ]
  expect(problems(spec({ hosts: ['api.helpdesk.test', 'files.helpdesk.test'], streams }))).toEqual([])
})

test('dynamic streams and streamTemplates pass community rules when properly annotated and are checked for schemaDrift, fullRefreshReason and singular names', () => {
  const {
    name: _n,
    path: _p,
    records: _r,
    primaryKey: _pk,
    schema: _s,
    schemaDrift: _sd,
    ...snapshot
  } = status
  const dynamicSpec = spec({
    config: [
      { key: 'api_key', label: 'API key', type: 'secret', required: true },
      {
        key: 'custom_reports',
        label: 'Custom reports',
        type: 'structured_list',
        itemLabel: 'Custom report',
        fields: [
          { key: 'name', label: 'Report name', type: 'string', required: true, unique: true },
          { key: 'metrics', label: 'Metrics', type: 'list', required: true },
        ],
      },
    ],
    streams: [
      {
        name: 'contact_property',
        hidden: true,
        path: '/properties/contacts',
        schema: { type: 'object', properties: { name: { type: 'string' }, type: { type: 'string' } } },
      },
      {
        name: 'object_schema',
        hidden: true,
        path: '/schemas',
        schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
      {
        ...snapshot,
        name: 'contact',
        path: '/contacts',
        primaryKey: ['id'],
        schema: { type: 'object', properties: {} },
        schemaFrom: { stream: 'contact_property', name: '{{ record.name }}', type: '{{ record.type }}' },
        schemaDrift: 'drop',
      },
      {
        ...snapshot,
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        schema: { type: 'object', properties: {} },
        schemaDrift: 'evolve',
      },
    ],
    streamTemplates: [
      {
        ...snapshot,
        id: 'custom_object',
        from: { type: 'stream', stream: 'object_schema' },
        defaultSelected: true,
        name: '{{ item.name }}',
        sourceId: '{{ item.id }}',
        path: '/objects/{{ item.id }}',
        primaryKey: ['id'],
        schema: { type: 'object', properties: { id: { type: 'string' } } },
        schemaFrom: { stream: 'contact_property', name: '{{ record.name }}', type: '{{ record.type }}' },
        schemaDrift: 'drop',
      },
      {
        ...snapshot,
        id: 'custom_report',
        from: { type: 'config', key: 'custom_reports' },
        name: '{{ item.name }}',
        sourceId: '{{ item.name }}',
        path: '/reports',
        schema: { type: 'object', properties: {} },
        schemaFrom: { from: '{{ item.metrics }}', name: '{{ record }}', type: 'number' },
        schemaDrift: 'drop',
      },
    ],
  })

  expect(problems(dynamicSpec)).toEqual([])

  const badTemplate = spec({
    streams: [
      {
        name: 'object_schema',
        hidden: true,
        path: '/schemas',
        schema: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' } } },
      },
    ],
    streamTemplates: [
      {
        id: 'custom_objects',
        from: { type: 'stream', stream: 'object_schema' },
        defaultSelected: true,
        name: '{{ item.name }}',
        sourceId: '{{ item.id }}',
        path: '/objects/{{ item.id }}',
        schema: { type: 'object', properties: { id: { type: 'string' } } },
      },
    ],
  })
  expect(paths(badTemplate)).toEqual([
    ['streamTemplates', 0, 'primaryKey'],
    ['streamTemplates', 0, 'fullRefreshReason'],
    ['streamTemplates', 0, 'schemaDrift'],
    ['streamTemplates', 0, 'id'],
  ])
})
