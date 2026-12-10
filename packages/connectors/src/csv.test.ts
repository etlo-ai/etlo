import { expect, test } from 'bun:test'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { noDial, wireBatchToRecords, type ConnectorContext } from '@etlo/connector-sdk'
import csv from './csv.ts'

async function csvFile(name: string, text: string) {
  const path = join(await mkdtemp(join(tmpdir(), 'etlo-csv-')), name)
  await writeFile(path, text)
  return path
}

const ctx = (path: string, extra: Record<string, unknown> = {}): ConnectorContext => ({
  config: { path, ...extra },
  secrets: {},
  fetch,
  dial: noDial,
  log: () => {},
  debug: () => {},
  signal: new AbortController().signal,
})

test('a column that appeared since discovery, named like a member every object has, is read as text', async () => {
  const path = await csvFile('people.csv', 'id\n1\n')
  const context = ctx(path, { primaryKey: 'id' })
  const [stream] = await csv.discover(context, { landed: [] })

  await writeFile(path, 'id,constructor\n1,Ada\n')
  const messages = await Array.fromAsync(csv.read(context, { stream: stream!, state: undefined }))

  expect(messages).toHaveLength(1)
  expect(messages[0]!.type).toBe('columns')
  expect(messages[0]!.type === 'columns' && wireBatchToRecords(messages[0]!.batch)).toEqual([
    { id: 1, constructor: 'Ada' },
  ])
})

test('infers column types and emits columnar batches preserving exact microsecond timestamps and nulls', async () => {
  const path = await csvFile(
    'Orders 2026.csv',
    'Order ID,Customer,Amount,Paid,Ordered On,Shipped At\n' +
      '1001,"Acme, Inc",120.5,true,2026-10-01,2026-10-02T10:00:00.123456Z\n' +
      '1002,Globex,80,FALSE,2026-10-02,\n',
  )
  const context = ctx(path, { primaryKey: 'Order ID' })

  const [stream] = await csv.discover(context, { landed: [] })
  expect(stream).toEqual({
    name: 'orders_2026',
    primaryKey: ['order_id'],
    syncMode: 'snapshot',
    columns: {
      order_id: 'BIGINT',
      customer: 'VARCHAR',
      amount: 'DOUBLE',
      paid: 'BOOLEAN',
      ordered_on: 'DATE',
      shipped_at: 'TIMESTAMP',
    },
  })

  const messages = await Array.fromAsync(csv.read(context, { stream: stream!, state: undefined }))
  expect(messages).toHaveLength(1)
  expect(messages[0]!.type).toBe('columns')
  expect(messages[0]!.type === 'columns' && wireBatchToRecords(messages[0]!.batch)).toEqual([
    {
      order_id: 1001,
      customer: 'Acme, Inc',
      amount: 120.5,
      paid: true,
      ordered_on: '2026-10-01',
      shipped_at: '2026-10-02T10:00:00.123456Z',
    },
    {
      order_id: 1002,
      customer: 'Globex',
      amount: 80,
      paid: false,
      ordered_on: '2026-10-02',
      shipped_at: null,
    },
  ])
})

test('streams a large file in bounded columnar batches, pausing while a batch waits', async () => {
  const rows = Array.from({ length: 12_345 }, (_, i) => `${i},"name, ${i}"`)
  const path = await csvFile('people.csv', `id,name\n${rows.join('\n')}\n`)
  const [stream] = await csv.discover(ctx(path), { landed: [] })
  expect(stream!.columns).toEqual({ id: 'BIGINT', name: 'VARCHAR' })

  const sizes: number[] = []
  let last: Record<string, unknown> | undefined
  for await (const message of csv.read(ctx(path), { stream: stream!, state: undefined })) {
    if (message.type !== 'columns') continue
    sizes.push(message.batch.rowCount)
    last = wireBatchToRecords(message.batch, message.batch.rowCount - 1, message.batch.rowCount)[0]
    // oxlint-disable-next-line etlo/no-sleep-in-tests -- a slow consumer: the parser must not run ahead of it
    await Bun.sleep(1)
  }
  expect(sizes).toEqual([4_999, 5_000, 2_346])
  expect(last).toEqual({ id: 12_344, name: 'name, 12344' })
})

test('values that do not fit the inferred type pass through for the runtime to flag', async () => {
  const path = await csvFile('mixed.csv', 'n,when\n1,2026-01-01T00:00:00Z\n2,2026-01-02T00:00:00Z\n')
  const [stream] = await csv.discover(ctx(path), { landed: [] })
  await writeFile(path, 'n,when\n1,2026-01-01T00:00:00Z\nlots,not a date\n')
  const messages = await Array.fromAsync(csv.read(ctx(path), { stream: stream!, state: undefined }))
  expect(messages).toHaveLength(1)
  expect(messages[0]!.type).toBe('columns')
  expect(messages[0]!.type === 'columns' && wireBatchToRecords(messages[0]!.batch)).toEqual([
    { n: 1, when: '2026-01-01T00:00:00.000000Z' },
    { n: 'lots', when: 'not a date' },
  ])
})

test('parse errors and ragged rows fail with the row number', async () => {
  const ragged = await csvFile('ragged.csv', 'a,b\n1,2\n3\n')
  const [stream] = await csv.discover(ctx(ragged), { landed: [] })
  await expect(Array.fromAsync(csv.read(ctx(ragged), { stream: stream!, state: undefined }))).rejects.toThrow(
    'CSV row 3 has 1 fields, but the header has 2',
  )

  const quotes = await csvFile('quotes.csv', 'a,b\n1,2\n3,"unterminated\n')
  await expect(Array.fromAsync(csv.read(ctx(quotes), { stream: stream!, state: undefined }))).rejects.toThrow(
    'CSV parse error on row 3',
  )
})

test('repeated headers get distinct column names', async () => {
  const path = await csvFile('dupes.csv', 'Name,name,NAME\na,b,c\n')
  const [stream] = await csv.discover(ctx(path), { landed: [] })
  expect(Object.keys(stream!.columns)).toEqual(['name', 'name_2', 'name_3'])
})
