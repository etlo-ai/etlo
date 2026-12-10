import { afterEach, describe, expect, test } from 'bun:test'
import type { ColumnType, ReadMessage, StreamSchema } from '@etlo/connector-sdk'
import { cleanup, duckdbOf } from '../testing/harness.ts'
import { openWith, sync } from './landing-fixtures.ts'

afterEach(cleanup)

describe('folded child parent keys', () => {
  const sent = (...list: Record<string, unknown>[]): ReadMessage => ({ type: 'records', records: list })

  const detailStream = (id: ColumnType): StreamSchema => ({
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

  test('a merge re-read of a parent with a partly null folded key replaces its child rows', async () => {
    const engine = await openWith(detailStream('VARCHAR'), 'merge')
    await sync(engine, sent({ database_id: 'd1', id: null, data_sources: [{ id: 's1' }] }))
    await sync(engine, sent({ database_id: 'd1', id: null, data_sources: [{ id: 's2' }] }))
    const rows = await duckdbOf(engine).rows<{ id: string }>(
      'select id from test.database_data_sources order by id',
    )
    expect(rows.map(({ id }) => id)).toEqual(['s2'])
  })

  test('a folded child key over VARCHAR and BIGINT parent columns lands a non-numeric value without a conversion error', async () => {
    const engine = await openWith(detailStream('BIGINT'), 'merge')
    await sync(engine, sent({ database_id: '1', id: 1, data_sources: [{ id: 's0' }] }))
    await sync(engine, sent({ database_id: 'not-a-number', id: null, data_sources: [{ id: 's1' }] }))

    const landed = await sync(
      engine,
      sent({ database_id: 'not-a-number', id: null, data_sources: [{ id: 's2' }] }),
    )
    expect(landed.error).toBeUndefined()
    expect(landed.status).toBe('succeeded')
    const rows = await duckdbOf(engine).rows<{ database_id: string; id: string }>(
      'select database_id, id from test.database_data_sources order by database_id, id',
    )
    expect(rows).toEqual([
      { database_id: '1', id: 's0' },
      { database_id: 'not-a-number', id: 's2' },
    ])
  })
})
