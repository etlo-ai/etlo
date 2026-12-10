import { afterEach, describe, expect, test } from 'bun:test'
import type { ColumnType, ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import type { Engine } from '../engine.ts'
import { cleanup, duckdbOf } from '../testing/harness.ts'
import {
  columnsOf,
  entries,
  feed,
  issueRows,
  issues,
  labelRows,
  ledger,
  ledgerRows,
  openWith,
  records,
  setMode,
  sync,
} from './landing-fixtures.ts'

afterEach(cleanup)

describe('a key value that does not fit its key column', () => {
  const numbered = (type: ColumnType) => {
    const stream = issues('incremental')
    return { ...stream, columns: { ...stream.columns, number: type } }
  }
  const numbers = (repository: string, ...list: unknown[]): ReadMessage => ({
    type: 'records',
    records: list.map((number) => ({ repository, number, title: `Issue ${String(number)}` })),
  })
  const keyed = async (engine: Engine) => {
    const rows = await duckdbOf(engine).rows<{ row: string }>(
      `select repository || '#' || number::varchar || ' ' || title as row from test.issue order by repository, number`,
    )
    return rows.map(({ row }) => row)
  }
  const keyError = (what: string, reason: string) =>
    `The key column number is BIGINT, but a record's number is ${what}, which BIGINT can't hold (${reason})`

  test.each(['merge', 'append', 'append_history', 'overwrite'] as const)(
    'in %s, text ids into a BIGINT key fail the stream and leave the table as it was',
    async (mode) => {
      const engine = await openWith(numbered('BIGINT'), mode)
      await sync(engine, numbers('acme/api', 1, 2))

      const failed = await sync(engine, numbers('acme/api', 'abc', 'def'))
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain(keyError("text, 'abc'", 'not a number'))
      expect(failed.error).toContain('sync the stream once in overwrite mode')
      expect(await keyed(engine)).toEqual(['acme/api#1 Issue 1', 'acme/api#2 Issue 2'])
    },
  )

  test.each(['merge', 'append', 'append_history'] as const)(
    'in %s, a key the connector now declares as text fails the stream while the table holds it as BIGINT',
    async (mode) => {
      const engine = await openWith(numbered('BIGINT'), mode)
      await sync(engine, numbers('acme/api', 1, 2))

      feed.stream = numbered('VARCHAR')
      const failed = await sync(engine, numbers('acme/api', 'abc', 'def'))
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain(keyError("text, 'abc'", 'not a number'))
      expect(await keyed(engine)).toEqual(['acme/api#1 Issue 1', 'acme/api#2 Issue 2'])
    },
  )

  test('one sync in overwrite rebuilds the table with the key in its declared type, as the error says', async () => {
    const engine = await openWith(numbered('BIGINT'))
    await sync(engine, numbers('acme/api', 1))
    feed.stream = numbered('VARCHAR')
    await setMode(engine, 'overwrite')
    const rebuilt = await sync(engine, numbers('acme/api', 'abc', 'def'))
    expect(rebuilt.status).toBe('succeeded')
    expect(await keyed(engine)).toEqual(['acme/api#abc Issue abc', 'acme/api#def Issue def'])
  })

  test('an id past int64 fails the stream, and nothing lands', async () => {
    const engine = await openWith(numbered('BIGINT'))
    const failed = await sync(engine, numbers('acme/api', 1, 18446744073709551615n))
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain(keyError('a number, 18446744073709551615', 'out of range for BIGINT'))
    expect(await keyed(engine)).toEqual([])
  })

  test('a switched read that lands in the old mode fails on a key the old table cannot hold', async () => {
    const engine = await openWith(numbered('BIGINT'))
    await sync(engine, numbers('acme/api', 1))

    feed.stream = numbered('VARCHAR')
    await setMode(engine, 'append_history')
    const failed = await sync(engine, numbers('acme/api', 'abc', 'def'), {
      type: 'skipped',
      partition: { repository: 'acme/web' },
    })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain(keyError("text, 'abc'", 'not a number'))
    expect(await keyed(engine)).toEqual(['acme/api#1 Issue 1'])
  })
})

describe('a record whose key is null', () => {
  const one = { repository: 'acme/api', number: 1, title: 'One' }
  const sent = (...list: Record<string, unknown>[]): ReadMessage => ({ type: 'records', records: list })

  test.each(['merge', 'append', 'append_history', 'overwrite'] as const)(
    'in %s, records whose key columns are all null or missing fail the stream and leave the table as it was',
    async (mode) => {
      const engine = await openWith(issues('incremental'), mode)
      await sync(engine, records([one]))

      const failed = await sync(
        engine,
        sent(
          { ...one, title: 'One, edited' },
          { repository: null, number: null, title: 'Draft' },
          { title: 'Note' },
        ),
      )
      expect(failed.status).toBe('failed')
      expect(failed.error).toContain("A record's key (repository, number) is null")
      expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
    },
  )

  test('a key with only some of its columns null lands', async () => {
    const engine = await openWith(issues('incremental'))
    const landed = await sync(engine, sent(one, { repository: 'acme/api', number: null, title: 'Draft' }))
    expect(landed.status).toBe('succeeded')
    expect(await issueRows(engine)).toEqual(['acme/api#1 One', 'acme/api#null Draft'])
  })

  const database = (id: ColumnType): StreamSchema => ({
    name: 'database',
    primaryKey: ['database_id', 'id'],
    columns: { database_id: 'VARCHAR', id, data_sources: 'JSON' },
    jsonSchema: {
      type: 'object',
      properties: {
        database_id: { type: 'string' },
        id: { type: id === 'BIGINT' ? 'integer' : 'string' },
        data_sources: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' } } } },
      },
    },
    syncMode: 'incremental',
  })

  test('a detail stream keyed on its id twice lands a record whose id is null', async () => {
    const engine = await openWith(database('VARCHAR'))
    const landed = await sync(engine, sent({ database_id: 'd1', id: null, data_sources: [{ id: 's1' }] }))
    expect(landed.status).toBe('succeeded')
  })

  test('a switched read of a detail stream whose id is null lands its child rows under the key it has', async () => {
    const engine = await openWith(database('BIGINT'))
    await sync(engine, sent({ database_id: '5', id: 5, data_sources: [{ id: 's0' }] }))

    feed.stream = database('VARCHAR')
    await setMode(engine, 'append_history', 'database')
    const landed = await sync(engine, sent({ database_id: '6', id: null, data_sources: [{ id: 's1' }] }), {
      type: 'skipped',
      partition: { database_id: '5' },
    })
    expect(landed.error).toBeUndefined()
    expect(landed.status).toBe('succeeded')
    const children = await duckdbOf(engine).rows<{ database_id: unknown; id: string }>(
      'select database_id, id from test.database_data_sources order by id',
    )
    expect(children.map((row) => [String(row.database_id), row.id])).toEqual([
      ['5', 's0'],
      ['6', 's1'],
    ])
  })

  const numbered = (type: ColumnType) => {
    const stream = issues('incremental', ['number'])
    return { ...stream, columns: { ...stream.columns, number: type } }
  }
  const retypedKeyError = "A row's key (number) is null in the column types its table holds"

  test('a switched read whose key becomes null in the old type fails the stream', async () => {
    const engine = await openWith(numbered('BIGINT'))
    await sync(engine, records([one]))

    feed.stream = numbered('VARCHAR')
    await setMode(engine, 'append_history')
    const failed = await sync(engine, sent({ repository: 'acme/web', number: '', title: 'Empty' }), {
      type: 'skipped',
      partition: { repository: 'acme/web' },
    })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain(retypedKeyError)
    expect(failed.error).toContain('sync the stream once in overwrite mode with nothing skipped')
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
  })
})

describe('in overwrite, a changed key waits while any partition is skipped', () => {
  const numbered = (type: ColumnType) => {
    const stream = issues('incremental')
    return { ...stream, columns: { ...stream.columns, number: type } }
  }
  const labelled = (repository: string, list: [unknown, string, string[]][]): ReadMessage => ({
    type: 'records',
    records: list.map(([number, title, labels]) => ({
      repository,
      number,
      title,
      labels: labels.map((name) => ({ name })),
    })),
  })
  const skippedWeb: ReadMessage = { type: 'skipped', partition: { repository: 'acme/web' } }
  const waits = (change: string, skipped: string) =>
    `issue: ${change}, so its tables are built on a new key, but the read skipped ${skipped}, whose rows can't be ` +
    'carried onto it. The tables keep what the last complete sync left, and the rows read this time were ' +
    'discarded. The new key lands once a read skips nothing: fix what made it skip (the connector log says why), ' +
    "or remove the value from the source's settings."
  const retyped = 'the column number changed from VARCHAR to BIGINT'
  const titlesOf = async (engine: Engine) => {
    const rows = await duckdbOf(engine).rows<{ title: string; n: number }>(
      `select title, count(*)::int as n from test.issue group by title order by title`,
    )
    return rows
  }
  const orphanLabels = async (engine: Engine) => {
    const [row] = await duckdbOf(engine).rows<{ n: number }>(
      `select count(*)::int as n from test.issue_label c where not exists (select 1 from test.issue t
       where t.repository = c.issue_repository and t.number = c.issue_number)`,
    )
    return row!.n
  }

  test('rows whose text keys would become one keep them all, and a read that skips nothing keeps the newer of each', async () => {
    const engine = await openWith(numbered('VARCHAR'), 'overwrite')
    const pairs = Array.from({ length: 40 }, (_, i) => i + 1)
    const older: ReadMessage = {
      type: 'records',
      records: pairs.map((n) => ({ repository: 'acme/web', number: `0${n}`, title: 'older' })),
    }
    const newer: ReadMessage = {
      type: 'records',
      records: pairs.map((n) => ({ repository: 'acme/web', number: `${n}`, title: 'newer' })),
    }
    await sync(engine, older)
    await sync(engine, newer, skippedWeb)
    expect(await titlesOf(engine)).toEqual([
      { title: 'newer', n: 40 },
      { title: 'older', n: 40 },
    ])

    feed.stream = numbered('BIGINT')
    const waited = await sync(engine, { type: 'records', records: [] }, skippedWeb)
    expect(waited.status).toBe('succeeded')
    expect(waited.warnings).toEqual([waits(retyped, 'repository acme/web')])
    expect(await titlesOf(engine)).toEqual([
      { title: 'newer', n: 40 },
      { title: 'older', n: 40 },
    ])
    const [{ type }] = (await duckdbOf(engine).rows<{ type: string }>(
      `select data_type as type from information_schema.columns
       where table_schema = 'test' and table_name = 'issue' and column_name = 'number'`,
    )) as [{ type: string }]
    expect(type).toBe('VARCHAR')

    const rebuilt = await sync(engine, older, newer)
    expect(rebuilt.warnings).toEqual([])
    expect(await titlesOf(engine)).toEqual([{ title: 'newer', n: 40 }])
  })

  test('parents whose text keys would become one keep their own items, and a read that skips nothing leaves no item without its parent', async () => {
    const engine = await openWith(numbered('VARCHAR'), 'overwrite')
    const web = labelled('acme/web', [
      ['01', 'Web zero-one', ['zero-one']],
      ['1', 'Web one', ['one']],
    ])
    await sync(engine, labelled('acme/api', [['1', 'Api one', ['api']]]), web)

    feed.stream = numbered('BIGINT')
    const waited = await sync(engine, labelled('acme/api', [[2, 'Api two', ['api']]]), skippedWeb)
    expect(waited.status).toBe('succeeded')
    expect(waited.warnings).toEqual([waits(retyped, 'repository acme/web')])
    expect((await issueRows(engine)).toSorted()).toEqual([
      'acme/api#1 Api one',
      'acme/web#1 Web one',
      'acme/web#1 Web zero-one',
    ])
    expect(await labelRows(engine)).toEqual(['acme/api#1 api', 'acme/web#1 one', 'acme/web#1 zero-one'])
    expect(await orphanLabels(engine)).toBe(0)

    const rebuilt = await sync(engine, labelled('acme/api', [[2, 'Api two', ['api']]]), web)
    expect(rebuilt.warnings).toEqual([])
    expect(await issueRows(engine)).toEqual(['acme/api#2 Api two', 'acme/web#1 Web one'])
    expect(await labelRows(engine)).toEqual(['acme/api#2 api', 'acme/web#1 one'])
    expect(await orphanLabels(engine)).toBe(0)
  })

  const tenanted = (stream: StreamSchema): StreamSchema => ({
    ...stream,
    primaryKey: ['tenant', 'number'],
    columns: { ...stream.columns, tenant: 'VARCHAR' },
    jsonSchema: {
      type: 'object',
      properties: { ...stream.jsonSchema!.properties, tenant: { type: 'string' } },
    },
  })
  const keyAdded = 'the primary key changed from (number) to (tenant, number)'
  const two: ReadMessage = {
    type: 'records',
    records: [{ tenant: 't', repository: 'acme/web', number: 2, title: 'Two', labels: [{ name: 'p1' }] }],
  }
  const skippedApi: ReadMessage = { type: 'skipped', partition: { repository: 'acme/api' } }

  test('a key column added keeps the tables and their child rows on the old key, and lands once a read skips nothing', async () => {
    const stream = issues('incremental', ['number'])
    const engine = await openWith(stream, 'overwrite')
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One', labels: ['bug'] }]))
    const labels = async () => {
      const rows = await duckdbOf(engine).rows(
        `select * exclude (_sync_errors, _synced_at) from test.issue_label order by name`,
      )
      return rows
    }

    feed.stream = tenanted(stream)
    const waited = await sync(engine, two, skippedApi)
    expect(waited.error).toBeUndefined()
    expect(waited.status).toBe('succeeded')
    expect(waited.warnings).toEqual([waits(keyAdded, 'repository acme/api')])
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
    expect(await columnsOf(engine, 'issue')).not.toContain('tenant')
    expect(await labels()).toEqual([{ issue_number: 1, name: 'bug' }])

    const rebuilt = await sync(engine, two)
    expect(rebuilt.warnings).toEqual([])
    expect(await issueRows(engine)).toEqual(['acme/web#2 Two'])
    expect(await labels()).toEqual([{ issue_tenant: 't', issue_number: 2, name: 'p1' }])
  })

  test('a child table that holds its parent key as another type than its parent waits too, rather than carrying rows that stop matching', async () => {
    const engine = await openWith(numbered('VARCHAR'), 'overwrite')
    await sync(engine, labelled('acme/web', [['01', 'Web zero-one', ['zero-one']]]))
    await duckdbOf(engine).write((conn) =>
      conn.run('alter table test.issue_label alter issue_number type BIGINT'),
    )
    expect(await orphanLabels(engine)).toBe(0)

    const waited = await sync(engine, labelled('acme/api', [['2', 'Api two', ['api']]]), skippedWeb)
    expect(waited.status).toBe('succeeded')
    expect(waited.warnings).toEqual([
      waits('the column issue_label.issue_number changed from BIGINT to VARCHAR', 'repository acme/web'),
    ])
    expect(await orphanLabels(engine)).toBe(0)

    const rebuilt = await sync(
      engine,
      labelled('acme/api', [['2', 'Api two', ['api']]]),
      labelled('acme/web', [['01', 'Web zero-one', ['zero-one']]]),
    )
    expect(rebuilt.warnings).toEqual([])
    expect(await orphanLabels(engine)).toBe(0)
    expect(await titlesOf(engine)).toEqual([
      { title: 'Api two', n: 1 },
      { title: 'Web zero-one', n: 1 },
    ])
  })

  test('a key column added to a stream without a child table lands no row with it null', async () => {
    const stream = issues('incremental', ['number'], ['labels'])
    const engine = await openWith(stream, 'overwrite')
    await sync(engine, records([{ repository: 'acme/api', number: 1, title: 'One' }]))

    feed.stream = tenanted(stream)
    const waited = await sync(engine, two, skippedApi)
    expect(waited.status).toBe('succeeded')
    expect(waited.warnings).toEqual([waits(keyAdded, 'repository acme/api')])
    expect(await issueRows(engine)).toEqual(['acme/api#1 One'])
    expect(await columnsOf(engine, 'issue')).not.toContain('tenant')
  })
})

describe('a UUID or DECIMAL key in merge', () => {
  test('a record whose UUID is spelled another way updates the row it names', async () => {
    const engine = await openWith(ledger(), 'merge')
    await sync(
      engine,
      entries(
        { id: '550e8400-e29b-41d4-a716-446655440000', amount: '1' },
        { id: '6ba7b810-9dad-11d1-80b4-00c04fd430c8', amount: '2' },
      ),
    )
    await sync(engine, entries({ id: '{550E8400E29B41D4A716446655440000}', amount: '3' }))
    expect((await ledgerRows(engine)).map(({ id, amount }) => `${id} ${amount}`)).toEqual([
      '6ba7b810-9dad-11d1-80b4-00c04fd430c8 2.000000000',
      '550e8400-e29b-41d4-a716-446655440000 3.000000000',
    ])
  })

  test('a record whose decimal key is spelled another way updates the row it names', async () => {
    const engine = await openWith(ledger({ amount: 'DECIMAL(10,2)', id: 'VARCHAR' }, ['amount']), 'merge')
    await sync(engine, entries({ id: 'first', amount: '1.5' }), entries({ id: 'second', amount: 2.25 }))
    await sync(engine, entries({ id: 'again', amount: 1.5 }), entries({ id: 'zeros', amount: '2.2500' }))
    expect((await ledgerRows(engine)).map(({ id, amount }) => `${amount} ${id}`)).toEqual([
      '1.50 again',
      '2.25 zeros',
    ])
  })

  test('a decimal key with a digit past the scale fails the stream and leaves the table as it was, since rounded it would update another row', async () => {
    const engine = await openWith(ledger({ amount: 'DECIMAL(10,2)', id: 'VARCHAR' }, ['amount']), 'merge')
    await sync(engine, entries({ id: 'first', amount: '2.25' }))
    const failed = await sync(engine, entries({ id: 'rounded', amount: '2.249' }))
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain('more than 2 digits after the decimal point')
    expect((await ledgerRows(engine)).map(({ id, amount }) => `${amount} ${id}`)).toEqual(['2.25 first'])
  })

  test('a malformed UUID key fails the stream and leaves the table as it was', async () => {
    const engine = await openWith(ledger(), 'merge')
    await sync(engine, entries({ id: '550e8400-e29b-41d4-a716-446655440000', amount: '1' }))
    const failed = await sync(engine, entries({ id: '550e8400', amount: '2' }))
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain("The key column id is UUID, but a record's id is text, '550e8400'")
    expect((await ledgerRows(engine)).map(({ amount }) => amount)).toEqual(['1.000000000'])
  })
})

describe("a child table's parent key", () => {
  const numbered = (type: ColumnType, without: ('labels' | 'title')[] = []) => {
    const stream = issues('incremental', ['number'], without)
    return { ...stream, columns: { ...stream.columns, number: type } }
  }
  const sent = (...list: Record<string, unknown>[]): ReadMessage => ({ type: 'records', records: list })
  const empty = { repository: 'acme/web', number: '', title: 'Empty', labels: [{ name: 'b' }] }
  const keyTypes = async (engine: Engine) => {
    const rows = await duckdbOf(engine).rows<{ name: string; type: string }>(
      `select table_name || '.' || column_name as name, data_type as type from information_schema.columns
       where table_schema = 'test' and column_name in ('number', 'issue_number') order by name`,
    )
    return rows.map(({ name, type }) => `${name} ${type}`)
  }
  const unjoined = async (engine: Engine) => {
    const rows = await duckdbOf(engine).rows<{ name: string }>(
      `select l.name from test.issue_label l
       where not exists (select 1 from test.issue i where i.number is not distinct from l.issue_number::varchar)`,
    )
    return rows.map(({ name }) => name)
  }

  test('made after its parent key was declared another type, it holds the type its parent holds', async () => {
    const engine = await openWith(numbered('VARCHAR', ['labels']))
    await sync(engine, sent({ repository: 'acme/api', number: 'n1', title: 'One' }))

    feed.stream = numbered('BIGINT')
    const landed = await sync(engine, sent({ repository: 'acme/api', number: 2, title: 'Two', labels: [] }))
    expect(landed.status).toBe('succeeded')
    expect(await keyTypes(engine)).toEqual(['issue.number VARCHAR', 'issue_label.issue_number VARCHAR'])
  })

  test('declared another type and back, a switched read in the old mode lands child rows that join their parent', async () => {
    const engine = await openWith(numbered('VARCHAR', ['labels']))
    await sync(engine, sent({ repository: 'acme/api', number: 'n1', title: 'One' }))
    feed.stream = numbered('BIGINT')
    await sync(engine, sent({ repository: 'acme/api', number: 2, title: 'Two', labels: [] }))

    feed.stream = numbered('VARCHAR')
    await setMode(engine, 'append_history')
    const landed = await sync(engine, sent(empty), { type: 'skipped', partition: { repository: 'acme/web' } })
    expect(landed.error).toBeUndefined()
    expect(landed.status).toBe('succeeded')
    expect(await unjoined(engine)).toEqual([])
  })

  test('held as another type than its parent, a parent key that types to NULL where the parent has one fails the stream, naming the column', async () => {
    const engine = await openWith(numbered('VARCHAR'), undefined, { allowInconsistentState: true })
    await sync(engine, sent({ repository: 'acme/api', number: '1', title: 'One', labels: [{ name: 'a' }] }))
    await duckdbOf(engine).write((conn) =>
      conn.run('alter table test.issue_label alter issue_number type BIGINT'),
    )

    const failed = await sync(engine, sent(empty))
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain("issue_label's parent-key column issue_number is BIGINT")
    expect(await unjoined(engine)).toEqual([])
  })

  test('held as another type than its parent, a switched read that lands in the old mode fails on such a parent key too', async () => {
    const engine = await openWith(numbered('VARCHAR'), undefined, { allowInconsistentState: true })
    await sync(engine, sent({ repository: 'acme/api', number: '1', title: 'One', labels: [] }))
    await duckdbOf(engine).write((conn) =>
      conn.run('alter table test.issue_label alter issue_number type BIGINT'),
    )

    await setMode(engine, 'append_history')
    const failed = await sync(engine, sent(empty), { type: 'skipped', partition: { repository: 'acme/web' } })
    expect(failed.status).toBe('failed')
    expect(failed.error).toContain("issue_label's parent-key column issue_number is BIGINT")
    expect(await unjoined(engine)).toEqual([])
  })
})
