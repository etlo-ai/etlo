import {
  buildColumnBatchFromStrings,
  defineConnector,
  type StreamSchema,
  type WireColumnBatch,
} from '@etlo/connector-sdk'

const allTypesStream: StreamSchema = {
  name: 'items',
  primaryKey: ['id'],
  syncMode: 'incremental',
  columns: {
    id: 'BIGINT',
    amount: 'DOUBLE',
    flag: 'BOOLEAN',
    ts: 'TIMESTAMP',
    day: 'DATE',
    clock: 'TIME',
    price: 'DECIMAL(18,4)',
    uid: 'UUID',
    bytes: 'BLOB',
    note: 'VARCHAR',
    doc: 'JSON',
  },
}

const moreStream: StreamSchema = {
  name: 'more',
  primaryKey: ['id'],
  syncMode: 'snapshot',
  columns: { id: 'BIGINT' },
}
const afterStream: StreamSchema = {
  name: 'after',
  primaryKey: ['id'],
  syncMode: 'snapshot',
  columns: { id: 'BIGINT' },
}

const RANDOM_FILL_MAX = 65_536

function incompressibleMegabyte() {
  const bytes = new Uint8Array(1024 * 1024)
  for (let offset = 0; offset < bytes.length; offset += RANDOM_FILL_MAX) {
    crypto.getRandomValues(bytes.subarray(offset, offset + RANDOM_FILL_MAX))
  }
  return bytes
}

function sampleColumnarBatch(idStart: number, count: number): WireColumnBatch {
  const rows: (string | null)[][] = []
  for (let i = 0; i < count; i++) {
    const id = idStart + i
    rows.push([
      String(id),
      i === 1 ? null : `${id}.25`,
      i % 2 === 0 ? 't' : 'f',
      `2026-03-04 05:06:07.${String(id % 1_000_000).padStart(6, '0')}+00`,
      '2024-02-29',
      '23:59:59.999999',
      `${id}.1234`,
      'A0EEBC99-9C0B-4EF8-BB6D-6BB9BD380A11',
      i === 1 ? '\\x' : '\\x00ff10',
      i === 1 ? '' : `Grüße_${id}`,
      i === 1 ? 'null' : `{"big":12345678901234567890,"n":${id}}`,
    ])
  }
  return buildColumnBatchFromStrings(
    [
      { name: 'id', type: 'BIGINT', sourceIndex: 0 },
      { name: 'amount', type: 'DOUBLE', sourceIndex: 1 },
      { name: 'flag', type: 'BOOLEAN', sourceIndex: 2 },
      { name: 'ts', type: 'TIMESTAMP', sourceIndex: 3 },
      { name: 'day', type: 'DATE', sourceIndex: 4 },
      { name: 'clock', type: 'TIME', sourceIndex: 5 },
      { name: 'price', type: 'DECIMAL(18,4)', sourceIndex: 6 },
      { name: 'uid', type: 'UUID', sourceIndex: 7 },
      { name: 'bytes', type: 'BLOB', sourceIndex: 8 },
      { name: 'note', type: 'VARCHAR', sourceIndex: 9 },
      { name: 'doc', type: 'JSON', sourceIndex: 10, rawJson: true },
    ],
    rows,
    { emptyStringIsNull: false, exactDoubleIntegers: true },
  )
}

function idBatch(ids: number[]): WireColumnBatch {
  return {
    rowCount: ids.length,
    columns: [
      {
        name: 'id',
        type: 'BIGINT',
        data: { kind: 'bigint', values: new BigInt64Array(ids.map((n) => BigInt(n))), nulls: null },
      },
    ],
  }
}

export const columnarTestConnector = defineConnector({
  id: 'test_columnar',
  name: 'Columnar',
  version: '1.0.0',
  description: 'test',
  hosts: [],
  configFields: [
    { key: 'mode', label: 'Mode', type: 'string' },
    { key: 'pages', label: 'Pages', type: 'number' },
  ],
  async discover(ctx) {
    if (ctx.config.mode === 'crash') return [allTypesStream, moreStream, afterStream]
    return [allTypesStream]
  },
  async *read(ctx, { stream }) {
    const mode = String(ctx.config.mode ?? 'full')
    switch (mode) {
      case 'full':
        yield { type: 'columns', batch: sampleColumnarBatch(1, 3) }
        yield { type: 'checkpoint', state: { after: 3 } }
        yield { type: 'columns', batch: sampleColumnarBatch(4, 2) }
        yield { type: 'checkpoint', state: { after: 5 } }
        return
      case 'backpressure': {
        const pages = Number(ctx.config.pages ?? 10)
        for (let page = 1; page <= pages; page++) {
          ctx.log(`sent ${page}`)
          yield { type: 'columns', batch: idBatch([page]) }
        }
        return
      }
      case 'crash':
        if (stream.name === 'more') {
          yield { type: 'columns', batch: idBatch([1]) }
          process.kill(process.pid, 'SIGKILL')
        }
        yield {
          type: 'columns',
          batch: stream.name === 'items' ? sampleColumnarBatch(1, 2) : idBatch([1, 2]),
        }
        return
      case 'stall':
        yield { type: 'columns', batch: sampleColumnarBatch(1, 1) }
        await Bun.sleep(50)
        while (true) {}
      case 'hungry': {
        yield { type: 'columns', batch: sampleColumnarBatch(1, 1) }
        const hoard: Uint8Array[] = []
        while (true) {
          hoard.push(incompressibleMegabyte())
          Bun.sleepSync(1)
        }
      }
    }
  },
  sourceRead: {
    chosenBy: { key: 'mode', value: 'source' },
    databaseBy: [],
    ready: async () => ({ lacks: [], statements: [] }),
    cleanUp: async () => [],
    async *read(_ctx, { committed }) {
      const heard = committed[Symbol.asyncIterator]()
      yield { type: 'snapshot', stream: 'items', from: 'start' }
      yield { type: 'columns', stream: 'items', batch: sampleColumnarBatch(1, 2) }
      yield { type: 'checkpoint', state: { at: 1 } }
      await heard.next()
      yield { type: 'columns', stream: 'items', batch: sampleColumnarBatch(3, 2) }
      yield { type: 'snapshot-end', stream: 'items' }
      yield { type: 'checkpoint', state: { at: 2 } }
    },
  },
})
