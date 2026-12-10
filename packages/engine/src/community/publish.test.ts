import { afterEach, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { communityKeys } from '@etlo/connector-sdk'
import {
  cleanup,
  type CommunityFixtureOptions,
  communityFixture,
  type FixtureConnector,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'

afterEach(cleanup)

const HANDLE = 'alice'

const helpdesk = (version: string) => ({
  id: 'helpdesk',
  name: 'Helpdesk',
  version,
  description: 'Tickets from Helpdesk.',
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
})

async function publisherEngine(specs: FixtureConnector[], options: CommunityFixtureOptions = {}) {
  const community = await communityFixture(specs, options)
  const engine = await openTestEngine({
    allowPrivateNetwork: true,
    community: { baseUrl: community.url, workerUrl: community.url },
  })
  const claimed = await engine.setCommunityHandle(owner, HANDLE)
  expect(claimed).toMatchObject({ claimed: true })
  return { engine, community }
}

test('publishing a connector the project wrote lands it in the community and the copy remembers the version', async () => {
  const { engine, community } = await publisherEngine([])
  await engine.saveConnector(owner, helpdesk('1.0.0'))

  const published = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })

  expect(published.result).toEqual({ published: true, id: '@alice/helpdesk', version: '1.0.1' })
  expect(published.commit).toEqual(expect.any(String))
  const listed = await engine.communityList(owner)
  expect(listed.connectors).toMatchObject([{ id: '@alice/helpdesk', name: 'Helpdesk', version: '1.0.1' }])
  const keys = communityKeys('@alice/helpdesk')
  expect(community.json(keys.spec)).toEqual(helpdesk('1.0.1'))
  expect(community.json(keys.record)).toEqual({ sourceMaterial: [] })
  expect(community.json(keys.tables)).toEqual({
    version: '1.0.1',
    tables: { ticket: { id: 'BIGINT', updated_at: 'TIMESTAMP' } },
  })
  const own = (await engine.connectorList(owner)).find((c) => c.id === 'helpdesk')
  expect(own).toMatchObject({
    version: '1.0.1',
    addedFrom: { connector: '@alice/helpdesk', version: '1.0.1', baseHash: expect.any(String) },
    editedFromCommunity: false,
  })
  const entries = await engine.historyEntries(owner)
  expect(entries.map((entry) => entry.title)).toEqual([
    'Published connector Helpdesk 1.0.1',
    'Saved connector Helpdesk',
    'Initial project',
  ])
  const changed = await engine.historyDiff(owner, published.commit!)
  expect(changed.map((file) => [file.path, file.change])).toEqual([
    ['connectors/helpdesk/added-from.json', 'added'],
    ['connectors/helpdesk/connector.json', 'modified'],
  ])
})

test('a copy published from the app takes a version the community publishes later, without fetching what it sent', async () => {
  const { engine, community } = await publisherEngine([])
  await engine.saveConnector(owner, helpdesk('1.0.0'))
  await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })
  await community.publish({ ...helpdesk('1.0.2'), author: HANDLE })

  const updated = await engine.updateFromCommunity(owner, 'helpdesk')

  expect(updated.result).toEqual({ id: 'helpdesk', version: '1.0.2' })
  expect((await engine.connectorList(owner)).find((c) => c.id === 'helpdesk')).toMatchObject({
    version: '1.0.2',
    addedFrom: { connector: '@alice/helpdesk', version: '1.0.2' },
  })
  expect(community.reads).not.toContain(`/${communityKeys('@alice/helpdesk').specAt('1.0.1')}`)
})

test('a version not greater than the community’s is refused here, with the next number, and nothing is sent', async () => {
  const { engine, community } = await publisherEngine([{ ...helpdesk('1.2.0'), author: HANDLE }])
  await engine.saveConnector(owner, helpdesk('1.2.0'))
  const before = await engine.historyEntries(owner)

  const refused = await engine.publishConnector(owner, 'helpdesk', { version: '1.2.0' })

  expect(refused.result).toEqual({
    published: false,
    problems: [
      {
        path: ['spec', 'version'],
        message:
          'connector.json: version 1.2.0 is not greater than the 1.2.0 the community holds; raise it, to 1.2.1 for a fix',
      },
    ],
  })
  expect(refused.commit).toBeNull()
  expect(community.publishes).toEqual([])
  expect(await engine.historyEntries(owner)).toEqual(before)
})

test('a publish checks its version against the index as the community holds it now, never the one last fetched', async () => {
  const { engine, community } = await publisherEngine([{ ...helpdesk('1.0.0'), author: HANDLE }])
  await engine.saveConnector(owner, helpdesk('1.0.0'))
  await engine.communityList(owner)
  await community.publish({ ...helpdesk('1.0.1'), author: HANDLE })

  const refused = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })

  expect(refused.result).toEqual({
    published: false,
    problems: [
      {
        path: ['spec', 'version'],
        message:
          'connector.json: version 1.0.1 is not greater than the 1.0.1 the community holds; raise it, to 1.0.2 for a fix',
      },
    ],
  })
  expect(community.publishes).toEqual([])
})

test('a spec that doesn’t parse is refused with its parse problems first, and nothing is sent', async () => {
  const { engine, community } = await publisherEngine([])
  await engine.saveConnector(owner, helpdesk('1.0.0'))
  const unparsed = { ...helpdesk('1.0.0'), streams: 'tickets' }
  await writeFile(
    join(workspaceOf(engine).root, 'connectors', 'helpdesk', 'connector.json'),
    JSON.stringify(unparsed),
  )

  const refused = await engine.publishConnector(owner, 'helpdesk', {})

  const [first] = 'problems' in refused.result ? refused.result.problems : []
  expect(first).toEqual({
    path: ['spec', 'streams'],
    message: 'connector.json: streams: Invalid input: expected array, received string',
  })
  expect(community.publishes).toEqual([])
})

test('the Worker’s refusal is shown with its path, and the project records nothing', async () => {
  const refuse = [{ path: ['tables', 'ticket'], message: 'Table ticket is gone or renamed; keep it' }]
  const { engine, community } = await publisherEngine([], { refuse })
  await engine.saveConnector(owner, helpdesk('1.0.0'))
  const before = await engine.historyEntries(owner)

  const refused = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })

  expect(refused.result).toEqual({ published: false, problems: refuse })
  expect(community.publishes).toEqual(['/connectors/@alice/helpdesk'])
  expect(await engine.historyEntries(owner)).toEqual(before)
  expect((await engine.connectorList(owner)).find((c) => c.id === 'helpdesk')).toMatchObject({
    version: '1.0.0',
    addedFrom: null,
  })
})

test('the record keeps what the community says a copy was built from, and is empty for the project’s own', async () => {
  const sourceMaterial = [{ type: 'docs' as const, url: 'https://helpdesk.test/docs' }]
  const { engine, community } = await publisherEngine([
    { ...helpdesk('1.0.0'), author: HANDLE, record: { sourceMaterial } },
  ])
  await engine.saveConnector(owner, helpdesk('1.0.0'))
  await workspaceOf(engine).saveAddedFrom('helpdesk', { connector: '@alice/helpdesk', version: '1.0.0' })

  const published = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.1' })

  expect(published.result).toMatchObject({ published: true, version: '1.0.1' })
  expect(community.json(communityKeys('@alice/helpdesk').record)).toEqual({ sourceMaterial })
})

test('publishing a connector with CSV/XML/JSON-array/ZIP/multi-URL file streams and declarative export jobs succeeds', async () => {
  const { engine, community } = await publisherEngine([])
  const updatedSchema = {
    type: 'object',
    properties: { id: { type: 'string' }, updated_at: { type: 'string', format: 'date-time' } },
  }
  const exportsConnector = {
    ...helpdesk('1.0.0'),
    id: 'report_exports',
    name: 'Report exports',
    description: 'CSV, XML, JSON-array and async export reports.',
    hosts: ['api.helpdesk.test', 'downloads.helpdesk.test'],
    streams: [
      {
        name: 'csv_export',
        export: {
          create: { path: '/v1/exports', body: { from: '{{ window.start }}', to: '{{ window.end }}' } },
          poll: { path: '/v1/exports/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          empty: 'NO_DATA',
          failed: 'FAILED',
          error: 'error',
          jobId: 'id',
        },
        file: {
          format: 'csv',
          urls: '{{ export.downloadUrls }}',
          entry: '*.csv',
          delimiter: '\t',
          skipRows: 1,
          nullValues: ['', '--'],
        },
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at', step: 'P7D', start: "{{ $millis() - $duration('P30D') }}" },
        schemaDrift: 'drop',
        schema: updatedSchema,
      },
      {
        name: 'xml_document',
        export: {
          create: { path: '/v1/xml-jobs' },
          poll: { path: '/v1/xml-jobs/{{ job.id }}' },
          status: 'status',
          done: 'DONE',
          emptyOnMissingUrl: true,
          jobId: 'id',
        },
        path: '/v1/documents/{{ export.documentId }}',
        file: { format: 'xml', url: '{{ response.url }}', recordPath: 'Orders.Order', forceArrays: ['Item'] },
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at' },
        schemaDrift: 'drop',
        schema: updatedSchema,
      },
      {
        name: 'json_bulk',
        path: '/v1/bulk.json',
        file: { format: 'json_array', recordsPath: 'results' },
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at' },
        schemaDrift: 'drop',
        schema: updatedSchema,
      },
    ],
  }
  const saved = await engine.saveConnector(owner, exportsConnector)
  expect(saved.result).toMatchObject({ saved: true })

  const published = await engine.publishConnector(owner, 'report_exports', { version: '1.0.1' })

  expect(published.result).toEqual({ published: true, id: '@alice/report_exports', version: '1.0.1' })
  const keys = communityKeys('@alice/report_exports')
  expect(community.json(keys.tables)).toEqual({
    version: '1.0.1',
    tables: {
      csv_export: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
      xml_document: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
      json_bulk: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
    },
  })
})

test('publishing a connector whose stream script uses file() is refused as project-only and sends nothing', async () => {
  const { engine, community } = await publisherEngine([])
  const scriptedConnector = {
    ...helpdesk('1.0.0'),
    id: 'scripted_files',
    name: 'Scripted files',
    hosts: ['api.helpdesk.test', 'downloads.helpdesk.test'],
    streams: [
      {
        name: 'ticket',
        script: 'ticket.js',
        posts: [{ path: '/v1/exports', reads: 'Starts an ephemeral ticket export' }],
        primaryKey: ['id'],
        incremental: { cursorField: 'updated_at' },
        schemaDrift: 'drop',
        schema: {
          type: 'object',
          properties: { id: { type: 'integer' }, updated_at: { type: 'string', format: 'date-time' } },
        },
      },
    ],
  }
  const script = `export default async function* read({ request, file }) {
  const { body } = await request('POST', '/v1/exports')
  yield* file(body.downloadUrl, { format: 'csv' })
}`
  const saved = await engine.saveConnector(owner, scriptedConnector, { scriptTexts: { ticket: script } })
  expect(saved.result).toMatchObject({ saved: true })

  const refused = await engine.publishConnector(owner, 'scripted_files', { version: '1.0.1' })

  expect(refused.result).toEqual({
    published: false,
    problems: [
      {
        path: ['spec', 'streams', 0, 'script'],
        message:
          'connector.json: streams.ticket has the script ticket.js, and a connector with a stream script stays in ' +
          'the project and is never published to the community',
      },
    ],
  })
  expect(refused.commit).toBeNull()
  expect(community.publishes).toEqual([])
})

test('publishing a connector with schemaFrom, schemaDrift evolve, structured_list and streamTemplates lands its dynamic tables snapshot and guards breaking changes', async () => {
  const { engine, community } = await publisherEngine([])
  const snapshotReason = (reason: string) => ({ fullRefreshReason: reason })
  const makeDynamic = (
    version: string,
    options: {
      dropBase?: boolean
      dropTemplate?: boolean
      changeNotes?: { version: string; note: string }[]
    } = {},
  ) => ({
    ...helpdesk(version),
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
        name: 'ticket_property',
        hidden: true,
        path: '/properties/tickets',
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
        schemaFrom: { stream: 'ticket_property', name: '{{ record.name }}', type: '{{ record.type }}' },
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

  await engine.saveConnector(owner, makeDynamic('1.0.0'))
  const first = await engine.publishConnector(owner, 'helpdesk', { version: '1.0.0' })
  expect(first.result).toEqual({ published: true, id: '@alice/helpdesk', version: '1.0.0' })
  expect(community.json(communityKeys('@alice/helpdesk').tables)).toEqual({
    version: '1.0.0',
    tables: {
      ticket: { columns: { id: 'BIGINT', updated_at: 'TIMESTAMP' }, dynamicColumns: true },
      event: { columns: { id: 'VARCHAR' }, dynamicColumns: true },
      custom_report: { columns: {}, template: true, dynamicColumns: true },
    },
  })

  await engine.saveConnector(owner, makeDynamic('1.1.0', { dropBase: true, dropTemplate: true }))
  const refused = await engine.publishConnector(owner, 'helpdesk', { version: '1.1.0' })
  expect(refused.result).toMatchObject({
    published: false,
    problems: [{ path: ['tables', 'ticket', 'updated_at'] }, { path: ['tables', 'custom_report'] }],
  })

  await engine.saveConnector(
    owner,
    makeDynamic('2.0.0', {
      dropBase: true,
      dropTemplate: true,
      changeNotes: [{ version: '2.0.0', note: 'Dropped ticket.updated_at and custom_report template.' }],
    }),
  )
  const major = await engine.publishConnector(owner, 'helpdesk', { version: '2.0.0' })
  expect(major.result).toEqual({ published: true, id: '@alice/helpdesk', version: '2.0.0' })
})
