import type { SourceReadMessage } from '@etlo/connector-sdk'
import type { Database } from '../database.ts'
import { keysParsed, keyText, rowsFetchedByKey, rowsParsed } from '../reads.ts'
import { tombstoneOf, type ChangedRecord, type KeyFetch, type TupleParse } from './changes.ts'

type RecordOf = Extract<ChangedRecord, { record: unknown }>

async function parsedTuples(db: Database, changes: ChangedRecord[]) {
  const byStream = new Map<string, TupleParse[]>()
  for (const change of changes) {
    if ('parse' in change) {
      const list = byStream.get(change.stream)
      if (list) list.push(change.parse)
      else byStream.set(change.stream, [change.parse])
    }
  }
  const records = new Map<TupleParse, Record<string, unknown>>()
  for (const tuples of byStream.values()) {
    const first = tuples[0]
    if (!first) continue
    const { table } = first
    const live = tuples.filter(({ deleted }) => !deleted)
    const gone = tuples.filter(({ deleted }) => deleted)
    const rows =
      live.length > 0
        ? await rowsParsed(
            db,
            table,
            live.map(({ row }) => row),
          )
        : []
    const keys =
      gone.length > 0
        ? await keysParsed(
            db,
            table,
            gone.map(({ row }) => row),
          )
        : []
    live.forEach((tuple, i) => {
      const row = rows[i]
      if (row) records.set(tuple, row)
    })
    gone.forEach((tuple, i) => {
      const key = keys[i]
      if (key) records.set(tuple, tombstoneOf(key, table))
    })
  }
  return records
}

async function fetchedRecords(db: Database, changes: ChangedRecord[]): Promise<RecordOf[]> {
  const asked = new Map<string, { fetch: KeyFetch; keys: Map<string, string[]> }>()
  for (const change of changes) {
    if (!('fetch' in change)) continue
    const keys = asked.get(change.stream)?.keys ?? new Map<string, string[]>()
    keys.set(keyText(change.fetch.key), change.fetch.key)
    asked.set(change.stream, { fetch: change.fetch, keys })
  }
  const found = new Map<string, Map<string, Record<string, unknown>>>()
  for (const [stream, { fetch, keys }] of asked) {
    found.set(stream, await rowsFetchedByKey(db, fetch.table, [...keys.values()]))
  }
  const parsed = await parsedTuples(db, changes)
  return changes.flatMap((change): RecordOf[] => {
    if ('record' in change) return [change]
    if ('parse' in change) {
      const record = parsed.get(change.parse)
      return record ? [{ stream: change.stream, record }] : []
    }
    const record = found.get(change.stream)?.get(keyText(change.fetch.key))
    return record ? [{ stream: change.stream, record }] : []
  })
}

export async function* replicatedRecordMessages(
  db: Database,
  batch: ChangedRecord[],
): AsyncGenerator<SourceReadMessage> {
  const changed = await fetchedRecords(db, batch)
  let start = 0
  for (let i = 1; i <= changed.length; i++) {
    const head = changed[start]
    if (!head) break
    const next = changed[i]
    if (!next || next.stream !== head.stream) {
      const records = changed.slice(start, i).map((change) => change.record)
      yield { type: 'records', stream: head.stream, records }
      start = i
    }
  }
}
