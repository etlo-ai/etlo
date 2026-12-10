import type { StreamLayout } from '@etlo/connector-sdk'
import type { DuckDB } from '../db/duckdb.ts'
import type { TableDeltaRecorder } from '../db/table-delta.ts'
import { systemClock, type Clock } from '../shared/clock.ts'
import { hitFailpoint, type FailpointHook } from '../shared/failpoints.ts'
import type { Destination, OpenOptions, SourceCheckpoint, StateStore, StreamWriter } from './destination.ts'
import {
  DEFAULT_ROWS_PER_PART,
  type StatementBounds,
  currentView,
  keysPerBucketForMemory,
} from './duckdb-landing.ts'
import { DuckDBStateStore, saveSourceState } from './duckdb-state-store.ts'
import { DuckDBStreamWriter } from './duckdb-stream-writer.ts'

export { currentView, type StatementBounds }

export class DuckDBDestination implements Destination {
  readonly state: StateStore
  private readonly explicitKeysPerBucket: number | undefined
  private readonly rowsPerPart: number
  private resolvedKeysPerBucket: number | undefined

  constructor(
    private readonly db: DuckDB,
    bounds: Partial<StatementBounds> = {},
    private readonly clock: Clock = systemClock,
    private readonly onTableDelta?: TableDeltaRecorder,
    private readonly failpoints?: FailpointHook,
  ) {
    this.state = new DuckDBStateStore(db, this.clock)
    this.explicitKeysPerBucket = bounds.keysPerBucket
    this.rowsPerPart = bounds.rowsPerPart ?? DEFAULT_ROWS_PER_PART
  }

  private async statementBounds(): Promise<StatementBounds> {
    if (this.explicitKeysPerBucket !== undefined) {
      return { keysPerBucket: this.explicitKeysPerBucket, rowsPerPart: this.rowsPerPart }
    }
    this.resolvedKeysPerBucket ??= keysPerBucketForMemory((await this.db.limits()).memoryLimit)
    return { keysPerBucket: this.resolvedKeysPerBucket, rowsPerPart: this.rowsPerPart }
  }

  async openStream(layout: StreamLayout, options: OpenOptions): Promise<StreamWriter> {
    return DuckDBStreamWriter.open(
      {
        db: this.db,
        bounds: await this.statementBounds(),
        clock: this.clock,
        onTableDelta: this.onTableDelta,
        failpoints: this.failpoints,
      },
      layout,
      options,
    )
  }

  async commitSource(namespace: string, writers: StreamWriter[], checkpoint: SourceCheckpoint | null) {
    const own = writers.map((writer) => {
      if (writer instanceof DuckDBStreamWriter) return writer
      throw new Error('A source commits only the writers its own destination opened')
    })
    const applied: DuckDBStreamWriter[] = []
    await this.db.transaction(async (conn) => {
      for (const writer of own) if (await writer.applyStaged(conn)) applied.push(writer)
      if (checkpoint) {
        await hitFailpoint(this.failpoints, 'sync:before-source-state-save', { namespace })
        await saveSourceState(conn, namespace, checkpoint.state, this.clock())
      }
    })
    for (const writer of applied) writer.stageCommitted()
  }

  async close() {}
}
