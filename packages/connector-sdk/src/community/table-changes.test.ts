import { expect, test } from 'bun:test'
import { parseConnectorSpec, type ConnectorSpec, type SpecFacts } from '../declarative/interpreter.ts'
import {
  changeNotesSince,
  parseTableSnapshot,
  sameSnapshot,
  tableChangeProblemsWithCurrent,
  tableSnapshot,
  type TableSnapshot,
} from './table-changes.ts'

const tableChangeProblems = (snapshot: TableSnapshot, spec: ConnectorSpec, facts: SpecFacts) =>
  tableChangeProblemsWithCurrent(snapshot, spec, tableSnapshot(spec, facts))

const snapshotIsCurrent = (snapshot: TableSnapshot, spec: ConnectorSpec, facts: SpecFacts) =>
  sameSnapshot(snapshot, tableSnapshot(spec, facts))

const issueSchema = (properties: Record<string, unknown>) => ({ type: 'object', properties })

function tracker(
  version: string,
  issueFields: Record<string, unknown>,
  extra: { streams?: unknown[]; changeNotes?: unknown[] } = {},
) {
  const input = {
    id: 'tracker',
    name: 'Tracker',
    version,
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    streams: [
      { name: 'issue', path: '/issues', primaryKey: ['id'], schema: issueSchema(issueFields) },
      ...(extra.streams ?? []),
    ],
    ...(extra.changeNotes ? { changeNotes: extra.changeNotes } : {}),
  }
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return parsed
}

const id = { type: 'string' }
const title = { type: 'string' }
const labels = {
  type: 'array',
  singular: 'label',
  items: { type: 'object', properties: { name: { type: 'string' } } },
}

const v1 = tracker('1.0.0', { id, title, labels })
const snapshot: TableSnapshot = tableSnapshot(v1.spec, v1.facts)

test('a snapshot lists every table a release lands, child tables included, with its columns', () => {
  expect(snapshot).toEqual({
    version: '1.0.0',
    tables: {
      issue: { id: 'VARCHAR', title: 'VARCHAR' },
      issue_label: { issue_id: 'VARCHAR', name: 'VARCHAR' },
    },
  })
})

test('a spec whose tables match its snapshot has no problems, at any version', () => {
  const same = tracker('1.0.1', { id, title, labels })
  expect(tableChangeProblems({ ...snapshot, version: '1.0.1' }, same.spec, same.facts)).toEqual([])
  expect(tableChangeProblems(snapshot, same.spec, same.facts)).toEqual([])
})

const kinds = (problems: { kind: string }[]) => problems.map((p) => p.kind)

test('added tables and columns pass without a version change or a new snapshot', () => {
  const comment = { name: 'comment', path: '/comments', primaryKey: ['id'], schema: issueSchema({ id }) }
  const grown = tracker('1.0.0', { id, title, labels, priority: { type: 'integer' } }, { streams: [comment] })
  expect(tableChangeProblems(snapshot, grown.spec, grown.facts)).toEqual([])
})

test('a snapshot is current only while it says what the spec lands, at its version', () => {
  expect(snapshotIsCurrent(snapshot, v1.spec, v1.facts)).toBe(true)
  const bumped = tracker('1.0.1', { id, title, labels })
  expect(snapshotIsCurrent(snapshot, bumped.spec, bumped.facts)).toBe(false)
  const grown = tracker('1.0.0', { id, title, labels, priority: { type: 'integer' } })
  expect(snapshotIsCurrent(snapshot, grown.spec, grown.facts)).toBe(false)
})

test('a snapshot listing the same tables and columns in another order is current, since models read columns by name', () => {
  const reordered: TableSnapshot = {
    version: '1.0.0',
    tables: {
      issue_label: { name: 'VARCHAR', issue_id: 'VARCHAR' },
      issue: { title: 'VARCHAR', id: 'VARCHAR' },
    },
  }
  expect(snapshotIsCurrent(reordered, v1.spec, v1.facts)).toBe(true)
})

test('a column whose type changed fails without a major version, like a rename', () => {
  const retyped = tracker('1.1.0', { id, title: { type: 'integer' }, labels })
  expect(tableChangeProblems(snapshot, retyped.spec, retyped.facts)).toEqual([
    expect.objectContaining({ kind: 'retyped', table: 'issue', column: 'title' }),
  ])
  const note = { version: '2.0.0', note: 'issue.title is now a number.' }
  const noted = tracker('2.0.0', { id, title: { type: 'integer' }, labels }, { changeNotes: [note] })
  expect(tableChangeProblems(snapshot, noted.spec, noted.facts)).toEqual([])
})

test('a column or table that disappears or is renamed fails without a major version', () => {
  const renamed = tracker('1.1.0', { id, name: title })
  expect(tableChangeProblems(snapshot, renamed.spec, renamed.facts)).toEqual([
    expect.objectContaining({ kind: 'removed', table: 'issue', column: 'title' }),
    expect.objectContaining({ kind: 'removed', table: 'issue_label', column: null }),
  ])
})

test('a major version with a change note may drop or rename tables and columns', () => {
  const note = { version: '2.0.0', note: 'issue.title is now issue.name; labels are no longer synced.' }
  const noted = tracker('2.0.0', { id, name: title }, { changeNotes: [note] })
  expect(tableChangeProblems(snapshot, noted.spec, noted.facts)).toEqual([])

  const unnoted = tracker('2.0.0', { id, name: title })
  expect(kinds(tableChangeProblems(snapshot, unnoted.spec, unnoted.facts))).toEqual(['removed', 'removed'])
  const minor = tracker('1.1.0', { id, name: title }, { changeNotes: [{ ...note, version: '1.0.0' }] })
  expect(kinds(tableChangeProblems(snapshot, minor.spec, minor.facts))).toEqual(['removed', 'removed'])
  const oldNote = tracker('3.0.0', { id, name: title }, { changeNotes: [note] })
  expect(kinds(tableChangeProblems(snapshot, oldNote.spec, oldNote.facts))).toEqual(['removed', 'removed'])
})

test('a change note is for a major version', () => {
  const input = { ...tracker('2.0.0', { id }).spec, changeNotes: [{ version: '2.1.0', note: 'Renamed.' }] }
  expect(parseConnectorSpec(input)).toMatchObject({ problems: [{ path: ['changeNotes', 0, 'version'] }] })
})

const notes = ['4.0.0', '2.0.0', '1.0.0', '3.0.0'].map((version) => ({
  version,
  note: `Changed in ${version}.`,
}))
const fourth = tracker('4.0.0', { id }, { changeNotes: notes }).spec

test("the change notes shown are those of each major after the last synced one, up to the spec's, oldest first", () => {
  const shown = (version: string) => changeNotesSince(fourth, version).map((note) => note.version)

  expect(shown('2.3.1')).toEqual(['3.0.0', '4.0.0'])
  expect(shown('0.9.0')).toEqual(['1.0.0', '2.0.0', '3.0.0', '4.0.0'])
  expect(shown('4.0.0')).toEqual([])
  expect(changeNotesSince({ ...fourth, version: '3.2.0' }, '1.0.0').map((note) => note.version)).toEqual([
    '2.0.0',
    '3.0.0',
  ])
})

test('no change notes show when either version is not x.y.z', () => {
  expect(changeNotesSince(fourth, 'latest')).toEqual([])
  expect(changeNotesSince(fourth, '2')).toEqual([])
  expect(changeNotesSince({ ...fourth, version: 'next' }, '1.0.0')).toEqual([])
})

function dynamicConnector(
  version: string,
  options: {
    contactProperties?: Record<string, unknown>
    includeCustomObject?: boolean
    customObjectProperties?: Record<string, unknown>
    includeCustomReport?: boolean
    changeNotes?: unknown[]
  } = {},
) {
  const input = {
    id: 'crm',
    name: 'CRM',
    version,
    hosts: ['api.example.com'],
    baseUrl: 'https://api.example.com',
    config: [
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
        name: 'contact',
        path: '/contacts',
        primaryKey: ['id'],
        schema: issueSchema(options.contactProperties ?? { id, email: { type: 'string' } }),
        schemaFrom: {
          stream: 'contact_property',
          name: '{{ record.name }}',
          type: '{{ record.type }}',
        },
        schemaDrift: 'drop',
      },
      {
        name: 'event',
        path: '/events',
        primaryKey: ['id'],
        schema: issueSchema({ id }),
        schemaDrift: 'evolve',
      },
    ],
    streamTemplates: [
      ...(options.includeCustomObject === false
        ? []
        : [
            {
              id: 'custom_object',
              from: { type: 'stream', stream: 'object_schema' },
              defaultSelected: true,
              name: '{{ item.name }}',
              sourceId: '{{ item.id }}',
              path: '/objects/{{ item.id }}',
              primaryKey: ['id'],
              schema: issueSchema(
                options.customObjectProperties ?? { id, updated_at: { type: 'string', format: 'date-time' } },
              ),
              schemaFrom: {
                stream: 'contact_property',
                name: '{{ record.name }}',
                type: '{{ record.type }}',
              },
              schemaDrift: 'drop',
            },
          ]),
      ...(options.includeCustomReport === false
        ? []
        : [
            {
              id: 'custom_report',
              from: { type: 'config', key: 'custom_reports' },
              name: '{{ item.name }}',
              sourceId: '{{ item.name }}',
              path: '/reports',
              schema: issueSchema({}),
              schemaDrift: 'evolve',
            },
          ]),
    ],
    ...(options.changeNotes ? { changeNotes: options.changeNotes } : {}),
  }
  const parsed = parseConnectorSpec(input)
  if ('problems' in parsed) throw new Error(parsed.problems.map((p) => p.message).join('; '))
  return parsed
}

test('a snapshot marks dynamic streams with dynamicColumns: true and streamTemplates with template: true', () => {
  const v1Dynamic = dynamicConnector('1.0.0')
  const snap = tableSnapshot(v1Dynamic.spec, v1Dynamic.facts)
  expect(snap).toEqual({
    version: '1.0.0',
    tables: {
      contact: { columns: { id: 'VARCHAR', email: 'VARCHAR' }, dynamicColumns: true },
      event: { columns: { id: 'VARCHAR' }, dynamicColumns: true },
      custom_object: {
        columns: { id: 'VARCHAR', updated_at: 'TIMESTAMP' },
        template: true,
        dynamicColumns: true,
      },
      custom_report: { columns: {}, template: true, dynamicColumns: true },
    },
  })
  expect(parseTableSnapshot(snap)).toEqual({ snapshot: snap })
  expect(snapshotIsCurrent(snap, v1Dynamic.spec, v1Dynamic.facts)).toBe(true)
})

test('dropping or retyping a declared base column on a dynamic stream or removing a template requires a major version and changeNotes', () => {
  const v1Dynamic = dynamicConnector('1.0.0')
  const snap = tableSnapshot(v1Dynamic.spec, v1Dynamic.facts)

  const droppedBase = dynamicConnector('1.1.0', { contactProperties: { id } })
  expect(tableChangeProblems(snap, droppedBase.spec, droppedBase.facts)).toEqual([
    expect.objectContaining({ kind: 'removed', table: 'contact', column: 'email' }),
  ])

  const retypedBase = dynamicConnector('1.1.0', {
    contactProperties: { id, email: { type: 'integer' } },
  })
  expect(tableChangeProblems(snap, retypedBase.spec, retypedBase.facts)).toEqual([
    expect.objectContaining({ kind: 'retyped', table: 'contact', column: 'email' }),
  ])

  const droppedTemplateColumn = dynamicConnector('1.1.0', { customObjectProperties: { id } })
  expect(tableChangeProblems(snap, droppedTemplateColumn.spec, droppedTemplateColumn.facts)).toEqual([
    expect.objectContaining({ kind: 'removed', table: 'custom_object', column: 'updated_at' }),
  ])

  const removedTemplate = dynamicConnector('1.1.0', { includeCustomReport: false })
  expect(tableChangeProblems(snap, removedTemplate.spec, removedTemplate.facts)).toEqual([
    expect.objectContaining({ kind: 'removed', table: 'custom_report', column: null }),
  ])

  const notedMajor = dynamicConnector('2.0.0', {
    contactProperties: { id },
    includeCustomReport: false,
    changeNotes: [{ version: '2.0.0', note: 'Dropped contact.email and custom_report template.' }],
  })
  expect(tableChangeProblems(snap, notedMajor.spec, notedMajor.facts)).toEqual([])
})
