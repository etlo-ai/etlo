import { describe, expect, test } from 'bun:test'
import type { StreamSchema } from '@etlo/connector-sdk'
import { BOOKKEEPING_COLUMNS } from '../db/warehouse.ts'
import type { SourceDef } from '../shared/types.ts'
import { planStreams } from './plan.ts'

const source: SourceDef = { id: 'test', name: 'Test', connector: 'test', config: {} }

const issue: StreamSchema = {
  name: 'issue',
  primaryKey: ['id'],
  syncMode: 'snapshot',
  columns: { id: 'BIGINT', title: 'VARCHAR' },
}

describe("a source's plan", () => {
  test('a stream whose set mode it cannot be read in is planned unavailable, saying which setting to change', () => {
    const appendFull = { ...source, streams: { issue: { mode: 'append' as const } } }
    const [planned] = planStreams(appendFull, [issue])
    expect(planned!.stream.unavailable).toBe(
      'issue: append needs a stream the connector reads incrementally: a full read appended every sync would add ' +
        'a complete copy each time. Set streams.issue.mode in sources/test.json to overwrite, merge or append_history.',
    )
  })

  test('a keyless incremental stream set to append_history is told it may append instead', () => {
    const keyless = { ...issue, primaryKey: [], syncMode: 'incremental' as const }
    const history = { ...source, streams: { issue: { mode: 'append_history' as const } } }
    const [planned] = planStreams(history, [keyless])
    expect(planned!.stream.unavailable).toBe(
      'issue has no primary key, and append_history needs one. Set streams.issue.mode in sources/test.json to ' +
        'overwrite or append, or remove it, which appends what each sync reads.',
    )
  })

  test('a setting for a stream the connector lacks still fails the plan', () => {
    const missing = { ...source, streams: { gone: {} } }
    expect(() => planStreams(missing, [issue])).toThrow(
      'Invalid stream settings in sources/test.json: streams.gone: the connector has no stream "gone"',
    )
  })

  test('a field named like a bookkeeping column lands in a column of another name, as a column starts with _ only before a digit', () => {
    const fields = [...BOOKKEEPING_COLUMNS, '2fa enabled']
    const columns = Object.fromEntries(fields.map((field) => [field, 'VARCHAR' as const]))
    const [planned] = planStreams(source, [{ ...issue, columns: { ...issue.columns, ...columns } }])
    const landed = fields.map((field) => planned!.layout.column(field))
    expect(landed.filter((column) => BOOKKEEPING_COLUMNS.includes(column!))).toEqual([])
    expect(landed.filter((column) => column!.startsWith('_'))).toEqual(['_2fa_enabled'])
  })

  test('an existing source without deletes retains mark compatibility, while a source with deletes remove resolves remove for merge, overwrite and append but keeps mark for append_history', () => {
    const keylessSnapshot: StreamSchema = { ...issue, name: 'csv_rows', primaryKey: [], syncMode: 'snapshot' }
    const keylessInc: StreamSchema = { ...issue, name: 'events', primaryKey: [], syncMode: 'incremental' }

    const existing = planStreams(source, [issue, keylessSnapshot, keylessInc])
    expect(existing.map((p) => [p.stream.name, p.mode, p.deletes])).toEqual([
      ['issue', 'merge', 'mark'],
      ['csv_rows', 'overwrite', 'mark'],
      ['events', 'append', 'mark'],
    ])

    const fresh = planStreams({ ...source, deletes: 'remove' }, [issue, keylessSnapshot, keylessInc])
    expect(fresh.map((p) => [p.stream.name, p.mode, p.deletes])).toEqual([
      ['issue', 'merge', 'remove'],
      ['csv_rows', 'overwrite', 'remove'],
      ['events', 'append', 'remove'],
    ])

    const [history] = planStreams(
      { ...source, deletes: 'remove', streams: { issue: { mode: 'append_history' } } },
      [issue],
    )
    expect(history!.deletes).toBe('mark')

    const [optedMark] = planStreams(
      { ...source, deletes: 'remove', streams: { csv_rows: { deletes: 'mark' } } },
      [keylessSnapshot],
    )
    expect(optedMark!.deletes).toBe('mark')
    expect(optedMark!.stream.unavailable).toBeUndefined()

    const optedRemove = planStreams(
      {
        ...source,
        streams: {
          issue: { deletes: 'remove' },
          csv_rows: { deletes: 'remove' },
          events: { deletes: 'remove' },
        },
      },
      [issue, keylessSnapshot, keylessInc],
    )
    expect(optedRemove.map((p) => [p.stream.name, p.deletes, p.stream.unavailable])).toEqual([
      ['issue', 'remove', undefined],
      ['csv_rows', 'remove', undefined],
      ['events', 'remove', undefined],
    ])
  })

  test('an unknown deletes setting or deletes on an append_history stream is reported with the setting to change', () => {
    const badStream = { ...source, streams: { issue: { deletes: 'soft' as 'mark' } } }
    const [unknown] = planStreams(badStream, [issue])
    expect(unknown!.stream.unavailable).toContain('streams.issue.deletes in sources/test.json')

    const onHistory = {
      ...source,
      streams: { issue: { mode: 'append_history' as const, deletes: 'remove' as const } },
    }
    const [wrongMode] = planStreams(onHistory, [issue])
    expect(wrongMode!.stream.unavailable).toContain('append_history')
    expect(wrongMode!.stream.unavailable).toContain('streams.issue.deletes in sources/test.json')

    const badSource = { ...source, deletes: 'soft' as 'mark' }
    expect(() => planStreams(badSource, [issue])).toThrow(
      'Invalid stream settings in sources/test.json: deletes',
    )
  })

  test('skips disabled streams, rejects duplicate discovered stream names, and preserves existing unavailable reasons', () => {
    const disabled = { ...source, streams: { issue: { enabled: false } } }
    expect(planStreams(disabled, [issue])).toEqual([])

    expect(() => planStreams(source, [issue, issue])).toThrow('two streams named "issue"')

    const alreadyUnavailable: StreamSchema = { ...issue, unavailable: 'upstream retired' }
    const [planned] = planStreams({ ...source, streams: { issue: { mode: 'append' as const } } }, [
      alreadyUnavailable,
    ])
    expect(planned!.stream.unavailable).toBe('upstream retired')
  })
})
