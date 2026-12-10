import { expect, test } from 'bun:test'
import type { JsonSchemaProperty, StreamSchema } from './connector.ts'
import { columnName, normalizeStream, normalizeStreams } from './normalize.ts'
import { columnTypes } from './json-schema.ts'

function stream(properties: Record<string, JsonSchemaProperty>, primaryKey = ['id']): StreamSchema {
  const jsonSchema = { type: 'object' as const, properties }
  return { name: 'issue', primaryKey, columns: columnTypes(jsonSchema), jsonSchema, syncMode: 'incremental' }
}

const id = { type: 'integer' } as const
const text = { type: ['null', 'string'] } as JsonSchemaProperty

test('column names are snake_case words, with meaningful symbols spelled out', () => {
  expect(columnName('updatedAt')).toBe('updated_at')
  expect(columnName('HTMLUrl')).toBe('html_url')
  expect(columnName('hs_object_id')).toBe('hs_object_id')
  expect(columnName('+1')).toBe('plus_1')
  expect(columnName('-1')).toBe('minus_1')
  expect(columnName('content-type')).toBe('content_type')
  expect(columnName('_links')).toBe('links')
  expect(columnName('2fa enabled')).toBe('_2fa_enabled')
  expect(columnName('%')).toBe('percent')
  expect(columnName('***')).toBe('column')
})

test('nested objects flatten into prefixed columns, and a declared singular sets the prefix', () => {
  const layout = normalizeStream(
    stream({
      id,
      head: { type: 'object', properties: { repo: { type: 'object', properties: { id, fullName: text } } } },
      reactions: { type: 'object', properties: { '+1': id, '-1': id } },
      properties: { type: 'object', singular: 'property', properties: { amount: { type: 'number' } } },
    }),
  )
  expect(layout.table.columns).toEqual({
    id: 'BIGINT',
    head_repo_id: 'BIGINT',
    head_repo_full_name: 'VARCHAR',
    reactions_plus_1: 'BIGINT',
    reactions_minus_1: 'BIGINT',
    property_amount: 'DOUBLE',
  })
  const { row } = layout.split({
    id: 7,
    head: { repo: { id: 3, fullName: 'acme/api' } },
    reactions: { '+1': 2 },
    properties: null,
  })
  expect(row).toEqual({
    id: 7,
    head_repo_id: 3,
    head_repo_full_name: 'acme/api',
    reactions_plus_1: 2,
    reactions_minus_1: undefined,
    property_amount: undefined,
  })
})

test('objects deeper than three levels, and objects without listed fields, stay JSON', () => {
  const fourth = { type: 'object', properties: { e: id } } as JsonSchemaProperty
  const third = { type: 'object', properties: { d: fourth, x: id } } as JsonSchemaProperty
  const layout = normalizeStream(
    stream({
      id,
      a: { type: 'object', properties: { b: { type: 'object', properties: { c: third } } } },
      free: { type: 'object' },
    }),
  )
  expect(layout.table.columns).toEqual({ id: 'BIGINT', a_b_c_d: 'JSON', a_b_c_x: 'BIGINT', free: 'JSON' })
  expect(layout.split({ id: 1, a: { b: { c: { d: { e: 4 } } } } }).row.a_b_c_d).toEqual({ e: 4 })
})

test('declared fields keep their names; a clash after renaming gets a number', () => {
  const layout = normalizeStream(
    stream({
      id,
      head: { type: 'object', properties: { repo: text } },
      head_repo: text,
      fooBar: text,
      foo_bar: text,
    }),
  )
  expect(Object.keys(layout.table.columns)).toEqual([
    'id',
    'head_repo_2',
    'head_repo',
    'foo_bar',
    'foo_bar_2',
  ])
  expect(layout.column('fooBar')).toBe('foo_bar')
  expect(layout.column('foo_bar')).toBe('foo_bar_2')
  expect(layout.column('head')).toBeUndefined()
})

test('arrays of objects and of plain values become child tables keyed by their parent', () => {
  const layout = normalizeStream(
    stream(
      {
        repository: text,
        number: id,
        labels: {
          type: 'array',
          singular: 'label',
          items: {
            type: 'object',
            properties: { id, name: text, owner: { type: 'object', properties: { login: text } } },
          },
        },
        assignees: { type: 'array', items: text },
      },
      ['repository', 'number'],
    ),
  )
  expect(layout.table).toEqual({
    name: 'issue',
    columns: { repository: 'VARCHAR', number: 'BIGINT' },
    primaryKey: ['repository', 'number'],
  })
  expect(layout.children).toEqual([
    {
      name: 'issue_label',
      field: 'labels',
      columns: {
        issue_repository: 'VARCHAR',
        issue_number: 'BIGINT',
        id: 'BIGINT',
        name: 'VARCHAR',
        owner_login: 'VARCHAR',
      },
      primaryKey: [],
      parentKey: ['issue_repository', 'issue_number'],
    },
    {
      name: 'issue_assignees',
      field: 'assignees',
      columns: { issue_repository: 'VARCHAR', issue_number: 'BIGINT', value: 'VARCHAR' },
      primaryKey: [],
      parentKey: ['issue_repository', 'issue_number'],
    },
  ])

  const split = layout.split({
    repository: 'acme/api',
    number: 4,
    labels: [{ id: 1, name: 'bug', owner: { login: 'ada' } }, { id: 2 }],
    assignees: [],
  })
  expect(split.row).toEqual({ repository: 'acme/api', number: 4 })
  expect(split.children).toEqual({
    issue_label: [
      { issue_repository: 'acme/api', issue_number: 4, id: 1, name: 'bug', owner_login: 'ada' },
      { issue_repository: 'acme/api', issue_number: 4, id: 2, name: undefined, owner_login: undefined },
    ],
    issue_assignees: [],
  })
  expect(layout.split({ repository: 'acme/api', number: 5 }).children.issue_label).toEqual([])
})

test("a child's parent-key column doesn't double the stream's name, and an item field can't take it", () => {
  const layout = normalizeStream(
    stream(
      { issue_id: id, tags: { type: 'array', items: { type: 'object', properties: { issue_id: text } } } },
      ['issue_id'],
    ),
  )
  expect(layout.children[0]!.columns).toEqual({ issue_id: 'BIGINT', issue_id_2: 'VARCHAR' })
})

function databaseStream() {
  const jsonSchema = {
    type: 'object' as const,
    properties: {
      database_id: text,
      id: text,
      data_sources: {
        type: 'array',
        items: { type: 'object', properties: { id: text } },
      } as JsonSchemaProperty,
    },
  }
  return normalizeStream({
    name: 'database',
    primaryKey: ['database_id', 'id'],
    columns: columnTypes(jsonSchema),
    jsonSchema,
    syncMode: 'incremental',
  })
}

test('a detail stream keyed on its own id twice, as partition and as record, gives its child one key column', () => {
  const layout = databaseStream()
  const child = layout.children[0]!
  expect(child.columns).toEqual({ database_id: 'VARCHAR', id: 'VARCHAR' })
  expect(child.parentKey).toEqual(['database_id', 'database_id'])
  const split = layout.split({ database_id: 'd1', id: 'd1', data_sources: [{ id: 's1' }] })
  expect(split.children[child.name]).toEqual([{ database_id: 'd1', id: 's1' }])
})

test('a folded child key holds the value of the pair that has one, whichever key it is', () => {
  const layout = databaseStream()
  const { name } = layout.children[0]!
  const laterNull = layout.split({ database_id: 'd1', id: null, data_sources: [{ id: 's1' }] })
  expect(laterNull.children[name]).toEqual([{ database_id: 'd1', id: 's1' }])
  const earlierMissing = layout.split({ id: 'd1', data_sources: [{ id: 's1' }] })
  expect(earlierMissing.children[name]).toEqual([{ database_id: 'd1', id: 's1' }])
})

test('a folded child key whose pair are both null is null, as its parent key is', () => {
  const layout = databaseStream()
  const split = layout.split({ database_id: null, id: null, data_sources: [{ id: 's1' }] })
  expect(split.children[layout.children[0]!.name]).toEqual([{ database_id: null, id: 's1' }])
})

test('a folded child key whose pair hold two values fails, naming both columns and the record', () => {
  const layout = databaseStream()
  expect(() => layout.split({ database_id: 'd1', id: 'd2', data_sources: [{ id: 's1' }] })).toThrow(
    /database_id is 'd1' and its id is 'd2'.*database_data_source/,
  )
})

test('a folded child key whose pair hold one value as a number and as text holds it', () => {
  const layout = databaseStream()
  const split = layout.split({ database_id: 7, id: '7', data_sources: [{ id: 's1' }] })
  expect(split.children[layout.children[0]!.name]).toEqual([{ database_id: 7, id: 's1' }])
})

test('a folded child key whose pair hold two values passes when the record has no child rows', () => {
  const layout = databaseStream()
  const split = layout.split({ database_id: 'd1', id: 'd2', data_sources: [] })
  expect(split.children[layout.children[0]!.name]).toEqual([])
})

test('two key fields whose names normalize alike give the child two key columns', () => {
  const jsonSchema = {
    type: 'object' as const,
    properties: {
      rowId: text,
      row_id: text,
      labels: { type: 'array', items: { type: 'object', properties: { name: text } } } as JsonSchemaProperty,
    },
  }
  const layout = normalizeStream({
    name: 'issue',
    primaryKey: ['rowId', 'row_id'],
    columns: columnTypes(jsonSchema),
    jsonSchema,
    syncMode: 'incremental',
  })
  expect(layout.table.primaryKey).toEqual(['row_id', 'row_id_2'])
  const child = layout.children[0]!
  expect(child.parentKey).toEqual(['issue_row_id', 'issue_row_id_2'])
  const split = layout.split({ rowId: 'r1', row_id: 'x1', labels: [{ name: 'bug' }] })
  expect(split.children[child.name]).toEqual([{ issue_row_id: 'r1', issue_row_id_2: 'x1', name: 'bug' }])
})

test('a key wanting the column another key was numbered into gets a column of its own', () => {
  const jsonSchema = {
    type: 'object' as const,
    properties: {
      rowId: text,
      row_id: text,
      row_id_2: text,
      labels: { type: 'array', items: { type: 'object', properties: { name: text } } } as JsonSchemaProperty,
    },
  }
  const layout = normalizeStream({
    name: 'issue',
    primaryKey: ['rowId', 'row_id', 'row_id_2'],
    columns: columnTypes(jsonSchema),
    jsonSchema,
    syncMode: 'incremental',
  })
  const child = layout.children[0]!
  expect(child.parentKey).toEqual(['issue_row_id', 'issue_row_id_2', 'issue_row_id_2_2'])
  const split = layout.split({ rowId: 'r', row_id: 'r', row_id_2: 'x', labels: [{ name: 'bug' }] })
  expect(split.children[child.name]).toEqual([
    { issue_row_id: 'r', issue_row_id_2: 'r', issue_row_id_2_2: 'x', name: 'bug' },
  ])
})

test("a third key wanting a detail stream's folded column gets a column of its own", () => {
  const jsonSchema = {
    type: 'object' as const,
    properties: {
      id: text,
      issue_id: text,
      issueId: text,
      labels: { type: 'array', items: { type: 'object', properties: { name: text } } } as JsonSchemaProperty,
    },
  }
  const layout = normalizeStream({
    name: 'issue',
    primaryKey: ['id', 'issue_id', 'issueId'],
    columns: columnTypes(jsonSchema),
    jsonSchema,
    syncMode: 'incremental',
  })
  const [child] = layout.children
  expect(child).toBeDefined()
  expect(child!.parentKey).toEqual(['issue_id', 'issue_id', 'issue_id_2'])
  const split = layout.split({ id: 'a', issue_id: 'a', issueId: 'c', labels: [{ name: 'bug' }] })
  expect(split.children[child!.name]).toEqual([{ issue_id: 'a', issue_id_2: 'c', name: 'bug' }])
})

test("a parent-key column named like the stream itself isn't prefixed either", () => {
  const repository = {
    ...stream({ repository: text, id, topics: { type: 'array', items: text } }),
    name: 'repository',
  }
  const layout = normalizeStream({ ...repository, primaryKey: ['repository', 'id'] })
  expect(layout.children[0]!.columns).toEqual({
    repository: 'VARCHAR',
    repository_id: 'BIGINT',
    value: 'VARCHAR',
  })
})

test('without a primary key, arrays stay JSON: their rows could not be told apart', () => {
  const layout = normalizeStream(stream({ name: text, tags: { type: 'array', items: text } }, []))
  expect(layout.children).toEqual([])
  expect(layout.table.columns).toEqual({ name: 'VARCHAR', tags: 'JSON' })
})

test('without a JSON Schema, columns keep their types and are only renamed', () => {
  const layout = normalizeStream({
    name: 'owner',
    primaryKey: ['ownerId'],
    columns: { ownerId: 'VARCHAR', teams: 'JSON' },
    syncMode: 'snapshot',
  })
  expect(layout.table).toEqual({
    name: 'owner',
    columns: { owner_id: 'VARCHAR', teams: 'JSON' },
    primaryKey: ['owner_id'],
  })
  expect(layout.split({ ownerId: 'o1', teams: [1] }).row).toEqual({ owner_id: 'o1', teams: [1] })
})

test("a record's misfits go to its row, each under the column its value lands in", () => {
  const layout = normalizeStream(stream({ id, updatedAt: { type: 'string', format: 'date-time' } }))
  const misfit = { column: 'updatedAt', value: 'yesterday', error: 'TIMESTAMP: not a timestamp' }
  const { row } = layout.split({ id: 1, updatedAt: null, _sync_errors: [misfit] })
  expect(row).toEqual({ id: 1, updated_at: null, _sync_errors: [{ ...misfit, column: 'updated_at' }] })
  expect(layout.split({ id: 2, updatedAt: null }).row).toEqual({ id: 2, updated_at: null })
})

test("a record's own fields are read, never what every object inherits", () => {
  const owner = { type: 'object', properties: { toString: text } } as JsonSchemaProperty
  const valueOf = { type: 'array', items: text } as JsonSchemaProperty
  const layout = normalizeStream(stream({ id, constructor: text, owner, valueOf }))
  const { row, children } = layout.split({ id: 1, owner: {} })
  expect(children).toEqual({ issue_value_of: [] })
  expect(Object.entries(row)).toEqual([
    ['id', 1],
    ['constructor', undefined],
    ['owner_to_string', undefined],
  ])
})

test('an object that arrives as something else leaves its columns NULL and listed, while a missing or null object leaves them NULL with no misfit', () => {
  const head = { type: 'object', properties: { repo: { type: 'object', properties: { id, name: text } } } }
  const layout = normalizeStream(stream({ id, head: head as JsonSchemaProperty }))
  expect(layout.split({ id: 1, head: [7] }).row).toEqual({
    id: 1,
    head_repo_id: undefined,
    head_repo_name: undefined,
    _sync_errors: [
      { column: 'head_repo_id', value: '[7]', error: 'BIGINT: head is an array, not an object' },
      { column: 'head_repo_name', value: '[7]', error: 'VARCHAR: head is an array, not an object' },
    ],
  })
  const { row } = layout.split({ id: 2, head: { repo: 'acme/api' } })
  expect(row._sync_errors).toEqual([
    { column: 'head_repo_id', value: 'acme/api', error: 'BIGINT: head.repo is a string, not an object' },
    { column: 'head_repo_name', value: 'acme/api', error: 'VARCHAR: head.repo is a string, not an object' },
  ])
  expect(layout.split({ id: 3, head: { repo: null } }).row._sync_errors).toBeUndefined()
  expect(layout.split({ id: 4 }).row._sync_errors).toBeUndefined()
})

test('an array that arrives as something else gives no child rows, and the row lists the child table', () => {
  const label = { type: 'object', properties: { name: text } } as JsonSchemaProperty
  const layout = normalizeStream(stream({ id, labels: { type: 'array', singular: 'label', items: label } }))
  const split = layout.split({ id: 1, labels: { name: 'bug' } })
  expect(split.children).toEqual({ issue_label: [] })
  expect(split.row._sync_errors).toEqual([
    { column: 'issue_label', value: '{"name":"bug"}', error: 'JSON: labels is an object, not an array' },
  ])
  expect(layout.split({ id: 2, labels: null }).row._sync_errors).toBeUndefined()

  const items = layout.split({ id: 3, labels: ['bug', { name: 'ui' }] }).children.issue_label
  expect(items).toEqual([
    {
      issue_id: 3,
      name: undefined,
      _sync_errors: [{ column: 'name', value: 'bug', error: 'VARCHAR: labels[] is a string, not an object' }],
    },
    { issue_id: 3, name: 'ui' },
  ])
})

test('a child table yields to a stream of its name: <stream>_<field>, then a number', () => {
  const labels = {
    type: 'array',
    singular: 'label',
    items: { type: 'object', properties: { name: text } },
  } as const
  const issue = stream({ id, labels: labels as JsonSchemaProperty })
  const issueLabel = { ...stream({ id, name: text }), name: 'issue_label' }
  const [first] = normalizeStreams([issue, issueLabel])
  expect(first!.layout.children.map((child) => child.name)).toEqual(['issue_labels'])

  const issueLabels = { ...stream({ id, name: text }), name: 'issue_labels' }
  const [numbered] = normalizeStreams([issue, issueLabel, issueLabels])
  expect(numbered!.layout.children.map((child) => child.name)).toEqual(['issue_label_2'])
})

test("streams' child tables never share a name, and a stream's own name is never taken", () => {
  const tags = { type: 'array', items: text } as JsonSchemaProperty
  const a = { ...stream({ id, tags }), name: 'a' }
  const aTags = { ...stream({ id, tags }), name: 'a_tags' }
  const aB = { ...stream({ id, b_tags: tags }), name: 'a_b' }
  const names = normalizeStreams([a, aTags, aB]).map(({ layout }) => [
    layout.table.name,
    ...layout.children.map((child) => child.name),
  ])
  expect(names).toEqual([
    ['a', 'a_tags_2'],
    ['a_tags', 'a_tags_tags'],
    ['a_b', 'a_b_b_tags'],
  ])
})

test('a connector lands in these tables; a difference here renames what every synced workspace holds', () => {
  const dateTime = { type: ['null', 'string'], format: 'date-time' } as JsonSchemaProperty
  const flag = { type: 'boolean' } as JsonSchemaProperty
  const repository = {
    ...stream(
      { fullName: text, id, private: flag, pushedAt: dateTime, topics: { type: 'array', items: text } },
      ['fullName'],
    ),
    name: 'repository',
  }
  const issue = stream(
    {
      repository: text,
      number: id,
      title: text,
      user: { type: 'object', properties: { login: text, id, siteAdmin: flag } },
      labels: {
        type: 'array',
        singular: 'label',
        items: { type: 'object', properties: { id, name: text, color: text } },
      },
      assignees: { type: 'array', items: text },
      reactions: { type: 'object', properties: { '+1': id, '-1': id, totalCount: id } },
      pullRequest: { type: 'object' },
      updatedAt: dateTime,
    },
    ['repository', 'number'],
  )
  const issueComment = {
    ...stream({ id, issueNumber: id, body: text, createdAt: dateTime }),
    name: 'issue_comment',
  }
  const deal = {
    ...stream(
      {
        id: text,
        properties: {
          type: 'object',
          singular: 'property',
          properties: {
            amount: { type: ['null', 'number'] },
            dealname: text,
            closedate: { type: ['null', 'string'], format: 'date' },
          },
        },
        associations: {
          type: 'object',
          properties: { companies: { type: 'array', items: { type: 'object', properties: { id: text } } } },
        },
        archived: flag,
      },
      ['id'],
    ),
    name: 'deal',
  }
  const landed = normalizeStreams([repository, issue, issueComment, deal]).map(({ layout }) => ({
    table: layout.table,
    children: layout.children,
  }))
  expect(landed).toEqual([
    {
      table: {
        name: 'repository',
        columns: { full_name: 'VARCHAR', id: 'BIGINT', private: 'BOOLEAN', pushed_at: 'TIMESTAMP' },
        primaryKey: ['full_name'],
      },
      children: [
        {
          name: 'repository_topics',
          field: 'topics',
          columns: { repository_full_name: 'VARCHAR', value: 'VARCHAR' },
          primaryKey: [],
          parentKey: ['repository_full_name'],
        },
      ],
    },
    {
      table: {
        name: 'issue',
        columns: {
          repository: 'VARCHAR',
          number: 'BIGINT',
          title: 'VARCHAR',
          user_login: 'VARCHAR',
          user_id: 'BIGINT',
          user_site_admin: 'BOOLEAN',
          reactions_plus_1: 'BIGINT',
          reactions_minus_1: 'BIGINT',
          reactions_total_count: 'BIGINT',
          pull_request: 'JSON',
          updated_at: 'TIMESTAMP',
        },
        primaryKey: ['repository', 'number'],
      },
      children: [
        {
          name: 'issue_label',
          field: 'labels',
          columns: {
            issue_repository: 'VARCHAR',
            issue_number: 'BIGINT',
            id: 'BIGINT',
            name: 'VARCHAR',
            color: 'VARCHAR',
          },
          primaryKey: [],
          parentKey: ['issue_repository', 'issue_number'],
        },
        {
          name: 'issue_assignees',
          field: 'assignees',
          columns: { issue_repository: 'VARCHAR', issue_number: 'BIGINT', value: 'VARCHAR' },
          primaryKey: [],
          parentKey: ['issue_repository', 'issue_number'],
        },
      ],
    },
    {
      table: {
        name: 'issue_comment',
        columns: { id: 'BIGINT', issue_number: 'BIGINT', body: 'VARCHAR', created_at: 'TIMESTAMP' },
        primaryKey: ['id'],
      },
      children: [],
    },
    {
      table: {
        name: 'deal',
        columns: {
          id: 'VARCHAR',
          property_amount: 'DOUBLE',
          property_dealname: 'VARCHAR',
          property_closedate: 'DATE',
          associations_companies: 'JSON',
          archived: 'BOOLEAN',
        },
        primaryKey: ['id'],
      },
      children: [],
    },
  ])
})
