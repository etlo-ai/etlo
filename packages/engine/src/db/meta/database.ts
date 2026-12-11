import { Database as Sqlite } from 'bun:sqlite'
import { systemClock, type Clock } from '../../shared/clock.ts'
import { AccessTokens } from './access-tokens.ts'
import { ChatStore } from './chat.ts'
import { MisfitCounts } from './misfit-counts.ts'
import { ModelChecksStore } from './model-checks.ts'
import { ModelsStore } from './models.ts'
import { PartitionsStore } from './partitions.ts'
import { ResponseShapesStore } from './response-shapes.ts'
import { RollupsStore } from './rollups.ts'
import { initMetaSchema } from './schema.ts'
import { SourceRuntimeStore } from './source-runtime.ts'
import { StreamRecords } from './stream-records.ts'
import { backfillSyncedRecordsFromRuns, seedStreamRecords, SyncRunsStore } from './sync-runs.ts'
import { TablesStore } from './tables.ts'
import { WidgetCacheStore } from './widget-cache.ts'

export class MetaDatabase {
  readonly tables: TablesStore
  readonly misfitCounts: MisfitCounts
  readonly models: ModelsStore
  readonly modelChecks: ModelChecksStore
  readonly syncRuns: SyncRunsStore
  readonly streamRecords: StreamRecords
  readonly sourceRuntime: SourceRuntimeStore
  readonly responseShapes: ResponseShapesStore
  readonly widgetCache: WidgetCacheStore
  readonly chat: ChatStore
  readonly partitions: PartitionsStore
  readonly accessTokens: AccessTokens
  readonly rollups: RollupsStore

  private constructor(
    private readonly db: Sqlite,
    clock: Clock,
  ) {
    this.tables = new TablesStore(db)
    this.misfitCounts = new MisfitCounts(db)
    this.models = new ModelsStore(db)
    this.modelChecks = new ModelChecksStore(db)
    this.syncRuns = new SyncRunsStore(db, clock)
    this.streamRecords = new StreamRecords(db)
    this.sourceRuntime = new SourceRuntimeStore(db)
    this.responseShapes = new ResponseShapesStore(db)
    this.widgetCache = new WidgetCacheStore(db)
    this.chat = new ChatStore(db)
    this.partitions = new PartitionsStore(db)
    this.accessTokens = new AccessTokens(db)
    this.rollups = new RollupsStore(db)
  }

  static open(path: string, clock: Clock = systemClock): MetaDatabase {
    const db = new Sqlite(path, { create: true })
    db.exec('pragma journal_mode = wal')
    db.exec(
      process.env.ETLO_TEST_RUN_FOLDER !== undefined
        ? 'pragma synchronous = off'
        : 'pragma synchronous = normal',
    )
    db.exec('pragma busy_timeout = 5000')
    db.exec('pragma temp_store = memory')
    db.exec('pragma cache_size = -16000')
    try {
      db.transaction(() => {
        const { createdStreamRecords, needsSyncedRecordsBackfill } = initMetaSchema(db)
        if (createdStreamRecords) seedStreamRecords(db)
        else if (needsSyncedRecordsBackfill) backfillSyncedRecordsFromRuns(db)
      })()
    } catch (error) {
      db.close()
      throw error
    }
    return new MetaDatabase(db, clock)
  }

  close(): void {
    this.db.close()
  }
}
