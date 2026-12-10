import { describe, expect, test } from 'bun:test'
import type { ReplicaIdentity, TableKind } from '@etlo/connector-sdk'
import { warehouseColumnOf, type PostgresType } from './column-types.ts'
import { columnNames, tableNames } from './names.ts'
import { listedTables, readInFullEvery } from './tables.ts'

test('a listed table is read in full every 7 days unless its setting names other days or off', () => {
  const listed = listedTables({
    tables: ['public.orders', 'public.events', 'audit.logins', 'visits'],
    cursors: { 'public.orders': 'updated_at', 'public.events': 'id', 'audit.logins': 'at' },
    snapshotDays: { 'public.events': 30, 'audit.logins': 'off' },
  })
  expect(listed.map(({ table, snapshotDays }) => [table, snapshotDays])).toEqual([
    ['orders', 7],
    ['events', 30],
    ['logins', 'off'],
    ['visits', 7],
  ])
})

test('a table whose schema or name holds a dot is read from where its quoted entry says', () => {
  const listed = listedTables({
    tables: ['"finance.ops".ledger', 'finance."ops.ledger"'],
    cursors: { '"finance.ops".ledger': 'at' },
  })
  expect(listed.map(({ schema, table, cursor }) => [schema, table, cursor])).toEqual([
    ['finance.ops', 'ledger', 'at'],
    ['finance', 'ops.ledger', null],
  ])
})

test('a table read by a cursor, or followed and partitioned, is read in full on its schedule; any other is not', () => {
  const read = (
    kind: TableKind,
    cursor: boolean,
    replicaIdentity: ReplicaIdentity = 'carries the primary key',
  ) => ({
    kind,
    keyed: true,
    replicaIdentity,
    cursor,
  })
  const ordinary = read('table', false)
  const partitioned = read('partitioned table', false)
  const withCursor = read('table', true)
  const unfollowable = read('partitioned table', false, 'lacks the primary key')
  expect(readInFullEvery(withCursor, 30, 'by query')).toBe(30)
  expect(readInFullEvery(ordinary, 7, 'by query')).toBe('off')
  expect(readInFullEvery(partitioned, 7, 'by query')).toBe('off')
  expect(readInFullEvery(ordinary, 7, 'by logical replication')).toBe('off')
  expect(readInFullEvery(withCursor, 7, 'by logical replication')).toBe('off')
  expect(readInFullEvery(partitioned, 30, 'by logical replication')).toBe(30)
  expect(readInFullEvery(unfollowable, 7, 'by logical replication')).toBe('off')
  expect(readInFullEvery(partitioned, 'off', 'by logical replication')).toBe('off')
})

describe('postgres column type mapping', () => {
  const NO_TYPMOD = -1
  const scalar = (name: string, typmod = NO_TYPMOD): PostgresType => ({ name, category: 'U', typmod })
  const numericTypmod = (precision: number, scale: number) => ((precision << 16) | (scale & 0x7ff)) + 4

  test('integers, floats, booleans, text and dates land as the types that hold them', () => {
    const landed = Object.fromEntries(
      ['int2', 'int4', 'int8', 'float4', 'float8', 'bool', 'text', 'varchar', 'bpchar', 'date'].map(
        (name) => [name, warehouseColumnOf(scalar(name))],
      ),
    )
    expect(landed).toEqual({
      int2: { type: 'BIGINT', read: 'as-text' },
      int4: { type: 'BIGINT', read: 'as-text' },
      int8: { type: 'BIGINT', read: 'as-text' },
      float4: { type: 'DOUBLE', read: 'as-text' },
      float8: { type: 'DOUBLE', read: 'as-text' },
      bool: { type: 'BOOLEAN', read: 'as-text' },
      text: { type: 'VARCHAR', read: 'as-text' },
      varchar: { type: 'VARCHAR', read: 'as-text' },
      bpchar: { type: 'VARCHAR', read: 'as-text' },
      date: { type: 'DATE', read: 'as-text' },
    })
  })

  test('uuid, bytea, time, json and jsonb keep what they are, and both timestamps land as TIMESTAMP', () => {
    const landed = ['uuid', 'bytea', 'time', 'json', 'jsonb', 'timestamp', 'timestamptz'].map(
      (name) => warehouseColumnOf(scalar(name)).type,
    )
    expect(landed).toEqual(['UUID', 'BLOB', 'TIME', 'JSON', 'JSON', 'TIMESTAMP', 'TIMESTAMP'])
  })

  test('numeric(p,s) lands as DECIMAL(p,s) up to 38 digits', () => {
    expect(warehouseColumnOf(scalar('numeric', numericTypmod(10, 2)))).toEqual({
      type: 'DECIMAL(10,2)',
      read: 'as-text',
    })
    expect(warehouseColumnOf(scalar('numeric', numericTypmod(38, 0))).type).toBe('DECIMAL(38,0)')
    expect(warehouseColumnOf(scalar('numeric', numericTypmod(1, 1))).type).toBe('DECIMAL(1,1)')
  })

  test('numeric with no precision, wider than 38 digits, or with a scale DuckDB has no type for lands as DECIMAL(38,9)', () => {
    const landed = [
      NO_TYPMOD,
      numericTypmod(39, 2),
      numericTypmod(1000, 0),
      numericTypmod(5, -2),
      numericTypmod(2, 5),
    ].map((typmod) => warehouseColumnOf(scalar('numeric', typmod)).type)
    expect(landed).toEqual([
      'DECIMAL(38,9)',
      'DECIMAL(38,9)',
      'DECIMAL(38,9)',
      'DECIMAL(38,9)',
      'DECIMAL(38,9)',
    ])
  })

  test('money lands as DECIMAL(19,2), read as a number rather than in the server’s currency format', () => {
    expect(warehouseColumnOf(scalar('money'))).toEqual({ type: 'DECIMAL(19,2)', read: 'as-numeric' })
  })

  test('arrays, ranges, composites, geometric types and hstore land as JSON in one column, read as JSON', () => {
    const landed = [
      { name: '_int4', category: 'A', typmod: NO_TYPMOD },
      { name: 'int4range', category: 'R', typmod: NO_TYPMOD },
      { name: 'int4multirange', category: 'R', typmod: NO_TYPMOD },
      { name: 'address', category: 'C', typmod: NO_TYPMOD },
      { name: 'point', category: 'G', typmod: NO_TYPMOD },
      { name: 'hstore', category: 'U', typmod: NO_TYPMOD },
    ].map(warehouseColumnOf)
    expect(new Set(landed.map(({ type, read }) => `${type} ${read}`))).toEqual(new Set(['JSON to-json']))
  })

  test("enums, inet, citext, interval, xml, timetz, bit strings and a type the connector doesn't know land as VARCHAR", () => {
    const landed = [
      { name: 'mood', category: 'E', typmod: NO_TYPMOD },
      { name: 'inet', category: 'I', typmod: NO_TYPMOD },
      { name: 'cidr', category: 'I', typmod: NO_TYPMOD },
      { name: 'macaddr', category: 'U', typmod: NO_TYPMOD },
      { name: 'citext', category: 'S', typmod: NO_TYPMOD },
      { name: 'interval', category: 'T', typmod: NO_TYPMOD },
      { name: 'xml', category: 'U', typmod: NO_TYPMOD },
      { name: 'timetz', category: 'D', typmod: NO_TYPMOD },
      { name: 'varbit', category: 'V', typmod: NO_TYPMOD },
      { name: 'tsvector', category: 'U', typmod: NO_TYPMOD },
    ].map(warehouseColumnOf)
    expect(new Set(landed.map(({ type, read }) => `${type} ${read}`))).toEqual(new Set(['VARCHAR as-text']))
  })
})

describe('postgres table and column naming', () => {
  test('a table in public is named after itself and one in another schema <schema>_<table>, both snake-cased', () => {
    const named = tableNames(
      [
        { schema: 'public', table: 'orders' },
        { schema: 'reports', table: 'daily' },
        { schema: 'public', table: 'OrderItems' },
        { schema: 'Sales Team', table: 'Q1 Targets' },
      ],
      [],
    )
    expect(named).toEqual({
      names: ['orders', 'reports_daily', 'order_items', 'sales_team_q1_targets'],
      notes: [],
    })
  })

  test('two tables whose names read the same unquoted are two tables, each named, and the note quotes them', () => {
    expect(
      tableNames(
        [
          { schema: 'a.b', table: 'c' },
          { schema: 'a', table: 'b.c' },
        ],
        [],
      ),
    ).toEqual({
      names: ['a_b_c', 'a_b_c_2'],
      notes: ['Postgres tables "a.b".c and a."b.c" would both land as a_b_c, so a."b.c" lands as a_b_c_2'],
    })
  })

  test('columns are snake-cased by the rules every source uses', () => {
    expect(columnNames('public.people', ['id', 'firstName', 'Total %', '2fa'], []).names).toEqual([
      'id',
      'first_name',
      'total_percent',
      '_2fa',
    ])
  })

  test('of two tables that would get one name, the one the source named first keeps it, and the run says so', () => {
    const named = tableNames(
      [
        { schema: 'a', table: 'b' },
        { schema: 'public', table: 'a_b' },
      ],
      [],
    )
    expect(named).toEqual({
      names: ['a_b', 'a_b_2'],
      notes: ['Postgres tables a.b and public.a_b would both land as a_b, so public.a_b lands as a_b_2'],
    })
  })

  test("a table named later that would get an existing one's name takes the suffix, and the others keep theirs", () => {
    expect(tableNames([{ schema: 'public', table: 'Orders' }], []).names).toEqual(['orders'])
    expect(
      tableNames(
        [
          { schema: 'public', table: 'Orders' },
          { schema: 'public', table: 'orders' },
          { schema: 'public', table: 'ORDERS' },
        ],
        [],
      ).names,
    ).toEqual(['orders', 'orders_2', 'orders_3'])
  })

  test('a suffix never takes a name another table already has', () => {
    expect(
      tableNames(
        [
          { schema: 'public', table: 'Orders' },
          { schema: 'public', table: 'orders' },
          { schema: 'public', table: 'orders_2' },
        ],
        [],
      ).names,
    ).toEqual(['orders', 'orders_3', 'orders_2'])
  })

  test('of two columns of one table that would get one name, the older keeps it and the newer is told apart by a suffix, and the run says so', () => {
    expect(columnNames('public.people', ['Name', 'id', 'name'], [])).toEqual({
      names: ['name', 'id', 'name_2'],
      notes: [
        'Columns Name and name of Postgres table public.people would both land as name, so name lands as name_2',
      ],
    })
  })

  test('a column named like an existing suffix takes a name of its own, and the column that had the suffix keeps it', () => {
    const given = [
      { name: 'order_id', source: 'OrderId' },
      { name: 'order_id_2', source: 'order_id' },
    ]
    expect(columnNames('public.orders', ['OrderId', 'order_id', 'order_id_2'], given)).toEqual({
      names: ['order_id', 'order_id_2', 'order_id_2_2'],
      notes: [
        'Columns order_id and order_id_2 of Postgres table public.orders would both land as order_id_2, so order_id_2 lands as order_id_2_2',
      ],
    })
  })

  test('a column dropped from a clash keeps its name while it is given, and the others keep theirs', () => {
    const given = [
      { name: 'order_id', source: 'OrderId' },
      { name: 'order_id_2', source: 'order_id' },
      { name: 'order_id_3', source: 'ORDER_ID' },
    ]
    expect(columnNames('public.orders', ['order_id', 'ORDER_ID'], given).names).toEqual([
      'order_id_2',
      'order_id_3',
    ])
    expect(columnNames('public.orders', ['order_id', 'ORDER_ID', 'Order_Id'], given).names).toEqual([
      'order_id_2',
      'order_id_3',
      'order_id_4',
    ])
  })

  test('a table taken out and ticked again comes back under the name it was given', () => {
    const given = [
      { name: 'a_b', source: 'a.b' },
      { name: 'a_b_2', source: 'public.a_b' },
    ]
    expect(
      tableNames(
        [
          { schema: 'public', table: 'a_b' },
          { schema: 'a', table: 'b' },
        ],
        given,
      ).names,
    ).toEqual(['a_b_2', 'a_b'])
  })
})
