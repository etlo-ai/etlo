import { describe, expect, test } from 'bun:test'
import { formatClashNote, landedOf, pinWarehouseNames, secretNamed } from './landed-names.ts'
import { tableEntry, tableOfEntry } from './table-entries.ts'

test('pins previously landed names and suffixes new clashes deterministically', () => {
  const given = [
    { name: 'order_id', source: 'OrderId' },
    { name: 'order_id_2', source: 'order_id' },
  ]
  const pinned = pinWarehouseNames(
    [{ source: 'OrderId' }, { source: 'order_id' }, { source: 'order_id_2' }],
    given,
  )
  expect(pinned.names).toEqual(['order_id', 'order_id_2', 'order_id_2_2'])
  expect(pinned.clashes.map((clash) => formatClashNote((sources) => `Columns ${sources}`, clash))).toEqual([
    'Columns order_id and order_id_2 would both land as order_id_2, so order_id_2 lands as order_id_2_2',
  ])
})

test('reserved names stay held and fresh items colliding with them take suffixes', () => {
  const pinned = pinWarehouseNames(
    [{ source: 'Email' }, { source: 'EMAIL' }, { source: 'custom' }],
    [],
    [{ name: 'email', source: 'email' }],
  )
  expect(pinned.names).toEqual(['email_2', 'email_3', 'custom'])
  expect(pinned.clashes.map((clash) => formatClashNote((sources) => `Columns ${sources}`, clash))).toEqual([
    'Columns email, Email and EMAIL would all land as email, so Email lands as email_2 and EMAIL as email_3',
  ])
})

test('a previously pinned name is not reused when that name is now reserved by a static declaration', () => {
  const pinned = pinWarehouseNames(
    [{ source: 'Foo!' }],
    [{ name: 'foo', source: 'Foo!' }],
    [{ name: 'foo', source: 'foo' }],
  )
  expect(pinned.names).toEqual(['foo_2'])
  expect(pinned.clashes.map((clash) => formatClashNote((sources) => `Columns ${sources}`, clash))).toEqual([
    'Columns foo and Foo! would both land as foo, so Foo! lands as foo_2',
  ])
})

test('landedOf extracts landed names from streams with sourceNames', () => {
  expect(
    landedOf([
      {
        name: 'contact',
        primaryKey: ['id'],
        columns: { id: 'BIGINT', deal_score: 'DOUBLE' },
        syncMode: 'snapshot',
        sourceNames: {
          stream: 'contact',
          columnSources: { deal_score: 'Deal Score' },
        },
      },
      {
        name: 'static_only',
        primaryKey: ['id'],
        columns: { id: 'BIGINT' },
        syncMode: 'snapshot',
      },
    ]),
  ).toEqual([
    {
      name: 'contact',
      source: 'contact',
      columns: [{ name: 'deal_score', source: 'Deal Score' }],
    },
  ])
})

test('secretNamed catches mixed-case, lowercased, uppercased, normalized, and punctuated secret forms and masks them case-insensitively', () => {
  const secrets = { token: 'mySecretToken99' }
  const leaked = secretNamed(
    [
      'safe_column',
      'mysecrettoken99',
      'MYSECRETTOKEN99',
      'my_secret_token99',
      'field_MySecretToken99',
      'field_my-secret-token99',
    ],
    secrets,
  )
  expect(leaked).toEqual(['***', '***', '***', 'field_***', 'field_***'])
  for (const shown of leaked) {
    expect(shown.toLowerCase()).not.toContain('mysecrettoken99')
    expect(shown.toLowerCase()).not.toContain('my_secret_token99')
    expect(shown.toLowerCase()).not.toContain('my-secret-token99')
  }
})

describe('a table named in a setting, as schema.table', () => {
  test('is written plain, and a name with a dot or a quote is quoted as Postgres quotes it', () => {
    expect(tableEntry({ schema: 'public', name: 'orders' })).toBe('public.orders')
    expect(tableEntry({ schema: 'finance.ops', name: 'ledger' })).toBe('"finance.ops".ledger')
    expect(tableEntry({ schema: 'finance', name: 'ops.ledger' })).toBe('finance."ops.ledger"')
    expect(tableEntry({ schema: 'public', name: 'say "hi"' })).toBe('public."say ""hi"""')
  })

  test('two tables whose names joined by a dot read the same stay apart', () => {
    expect(tableOfEntry('"finance.ops".ledger', 'public')).toEqual({ schema: 'finance.ops', name: 'ledger' })
    expect(tableOfEntry('finance."ops.ledger"', 'public')).toEqual({ schema: 'finance', name: 'ops.ledger' })
    expect(tableOfEntry('public."say ""hi"""', 'public')).toEqual({ schema: 'public', name: 'say "hi"' })
  })

  test('reads an entry written before names were quoted as it was read then, at its first dot', () => {
    expect(tableOfEntry('public.orders', 'public')).toEqual({ schema: 'public', name: 'orders' })
    expect(tableOfEntry('finance.ops.ledger', 'public')).toEqual({ schema: 'finance', name: 'ops.ledger' })
    expect(tableOfEntry('visits', 'public')).toEqual({ schema: 'public', name: 'visits' })
  })
})
