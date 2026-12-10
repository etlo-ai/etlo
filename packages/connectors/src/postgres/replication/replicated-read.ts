import {
  errorMessage,
  waitFor,
  type ConnectorContext,
  type LandedNames,
  type ReplicationNames,
  type SourceReadiness,
  type SourceReadMessage,
  type SourceReadRequest,
} from '@etlo/connector-sdk'
import { Database } from '../database.ts'
import { shownName } from '../names.ts'
import { tableRead } from '../reads.ts'
import { isFollowable, landedOf, listedTables, readableTables, type Table } from '../tables.ts'
import { cleanedUp } from './cleanup.ts'
import { ChangedRows } from './changes.ts'
import { applyWalChanges } from './apply-changes.ts'
import { serverFacts, slotOf } from './facts.ts'
import { formatWalPosition, parseWalPosition, type WalPosition } from './position.ts'
import {
  partitionedToResnapshot,
  partitionLeavesByStream,
  updatedPartitionLeaves,
  type PartitionLeaves,
} from './partitions.ts'
import {
  Acknowledged,
  positionOf,
  savedState,
  snapshotPartitionsFor,
  snapshotProgress,
  withSnapshotLeaves,
  type FollowedState,
  type TableProgress,
} from './state.ts'
import {
  createPublication,
  createSlot,
  dropSlot,
  lacksOf,
  setPublicationTables,
  slotsCapped,
  statementsFor,
  type ServerFacts,
  type SlotMaking,
} from './readiness.ts'
import { lostSlotDropped, slotBusy, slotLoss, uncappedSlotDropped, uncappedSlotLeft } from './slot.ts'
import { ReplicationStream } from './stream.ts'

const DEFAULT_SENDER_TIMEOUT_MS = 60_000

const BUSY_GRACE_MS = 5_000

const FIRST_BUSY_WAIT_MS = 250

const MOST_BUSY_WAIT_MS = 5_000

export const NOT_APPROVED =
  "Logical replication runs statements in the database that only the user approves, and this source's aren't " +
  "approved: choose logical replication in the source's settings on the Data page and approve them there"

async function listed(ctx: ConnectorContext, db: Database, landed: LandedNames[]) {
  const listing = listedTables(ctx.config)
  const user = String(ctx.config.user)
  const { tables } = await readableTables(db, listing, user, landed, 'by logical replication')
  return tables
}

export async function readinessOf(ctx: ConnectorContext, names: ReplicationNames): Promise<SourceReadiness> {
  const db = await Database.open(ctx)
  try {
    const tables = asksTables(ctx.config) ? followable(await listed(ctx, db, [])) : []
    const facts = await serverFacts(ctx, db, names, tables)
    return { lacks: lacksOf(facts, names, tables, 'first'), statements: statementsFor(names, tables, facts) }
  } finally {
    await db.close()
  }
}

const asksTables = (config: Record<string, unknown>) =>
  Array.isArray(config.tables) && config.tables.length > 0

function sameShape(a: Table, b: Table) {
  const typesOf = ({ columns }: Table) =>
    columns
      .map(({ source, typeId }) => `${source}\0${typeId}`)
      .toSorted((x, y) => x.localeCompare(y))
      .join('\0')
  return typesOf(a) === typesOf(b) && a.stream.primaryKey.join('\0') === b.stream.primaryKey.join('\0')
}

const followable = (tables: Table[]) =>
  tables.filter(({ stream, replicaIdentity }) =>
    isFollowable({ keyed: stream.primaryKey.length > 0, replicaIdentity }),
  )

function required<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`ReplicatedRead requires ${what}`)
  return value
}

export class ReplicatedRead {
  private db: Database | null = null
  private replication: Database | null = null
  private state: FollowedState | null = null
  private readonly truncated = new Set<Table>()
  private readonly reshaped = new Set<Table>()

  constructor(
    private readonly ctx: ConnectorContext,
    private readonly request: SourceReadRequest,
  ) {}

  private requireDb = () => required(this.db, 'an open database connection')
  private requireReplication = () => required(this.replication, 'an open replication connection')
  private requireState = () => required(this.state, 'initialized replication state')

  private async prepareSlot(db: Database, names: ReplicationNames, saved: ReturnType<typeof savedState>) {
    const found = await slotOf(db, names)
    const loss = slotLoss(names.slot, found, saved ? parseWalPosition(saved.position) : 'none')
    const making: SlotMaking = loss !== null ? 'again' : saved !== null ? 'held' : 'first'
    const slotLeft = found.status !== 'missing' && (loss !== null || saved === null)
    if (slotLeft) {
      await this.slotFree(names)
      await db.approved(dropSlot(names))
    }
    const told = slotLeft && loss !== null ? [lostSlotDropped(names.slot)] : []
    return { loss, making, told }
  }

  async *read(): AsyncGenerator<SourceReadMessage> {
    const { approval } = this.request
    if (approval.status !== 'approved') throw new Error(NOT_APPROVED)
    const { names } = approval
    try {
      const db = await Database.open(this.ctx)
      this.db = db
      const listedTables = await listed(this.ctx, db, landedOf(this.request.streams))
      const requested = this.requested(listedTables)
      const published = followable(listedTables)
      if (published.length === 0) {
        yield* this.unfollowed(names, requested)
        return
      }
      const tables = followable(requested)
      const readWhole = requested.filter((table) => !tables.includes(table))
      const saved = savedState(this.request.state, names.slot)
      const { loss, making, told } = await this.prepareSlot(db, names, saved)
      const facts = yield* this.ready(db, names, published, making, told)
      const initialLeaves = await partitionLeavesByStream(db, tables)
      await this.publish(db, names, published, facts)
      yield* this.readWhole(db, readWhole)
      this.replication = await Database.open(this.ctx, 'replication')
      yield* this.started(names, saved, loss, tables)
      const missedFollowed = this.followingThoughMissed(tables)
      yield* this.snapshots(db, tables, initialLeaves)
      const leaves = yield* this.changes(names, tables)
      yield* this.snapshotsAfterChanges(db, tables, missedFollowed, leaves)
      const state = this.requireState()
      const recorded = updatedPartitionLeaves(leaves, state.tables, state.partitions)
      if (recorded) {
        state.partitions = recorded
        yield this.checkpoint()
      }
    } finally {
      await this.replication?.close()
      await this.db?.close()
    }
  }

  private async *unfollowed(names: ReplicationNames, tables: Table[]): AsyncGenerator<SourceReadMessage> {
    for (const { what, statement } of await cleanedUp(this.ctx, names, 'whether or not the slot is')) {
      yield { type: 'warning', message: `${what} ${statement}` }
    }
    yield { type: 'checkpoint', state: null }
    yield* this.readWhole(this.requireDb(), tables)
  }

  private requested(tables: Table[]) {
    const names = new Set(this.request.streams.map(({ name }) => name))
    return tables.filter((table) => names.has(table.stream.name))
  }

  private async *ready(
    db: Database,
    names: ReplicationNames,
    tables: Table[],
    making: SlotMaking,
    told: string[],
  ): AsyncGenerator<SourceReadMessage, ServerFacts> {
    const facts = await serverFacts(this.ctx, db, names, tables)
    const lacks = lacksOf(facts, names, tables, making)
    if (lacks.length === 0) return facts
    const dropped = making === 'held' && !slotsCapped(facts) ? await this.dropUncappedSlot(db, names) : null
    if (dropped?.status === 'dropped') yield { type: 'checkpoint', state: null }
    const lacking = lacks.map((lack) =>
      lack.kind === 'owner-runs' ? `${lack.message}: ${lack.statement}` : lack.message,
    )
    throw new Error([...told, ...(dropped ? [dropped.message] : []), ...lacking].join('\n'))
  }

  private async dropUncappedSlot(db: Database, names: ReplicationNames) {
    try {
      await db.approved(dropSlot(names))
      return { status: 'dropped' as const, message: uncappedSlotDropped(names.slot) }
    } catch (error) {
      return { status: 'left' as const, message: uncappedSlotLeft(names, errorMessage(error)) }
    }
  }

  private async publish(db: Database, names: ReplicationNames, tables: Table[], facts: ServerFacts) {
    const { publication } = facts
    if (publication === 'missing') {
      await db.approved(createPublication(names, tables))
      return
    }
    const wanted = new Set(tables.map(shownName))
    const same =
      publication.tables.length === wanted.size && publication.tables.every((name) => wanted.has(name))
    if (!same && facts.makesPublication) await db.approved(setPublicationTables(names, tables))
  }

  private async *started(
    names: ReplicationNames,
    saved: FollowedState | null,
    loss: string | null,
    tables: Table[],
  ): AsyncGenerator<SourceReadMessage> {
    if (saved && loss === null) {
      this.state = this.withFollowed(saved, tables)
    } else {
      const position = await this.madeSlot(names)
      const fresh: FollowedState = {
        slot: names.slot,
        position: formatWalPosition(position),
        tables: {},
        lostSlot: loss,
        partitions: {},
      }
      this.state = this.withFollowed(fresh, tables)
      yield this.checkpoint()
    }
    if (this.state.lostSlot !== null) yield { type: 'warning', message: this.state.lostSlot }
  }

  private withFollowed(state: FollowedState, followed: Table[]): FollowedState {
    const missed = new Set(this.request.missedChanges)
    const tables: Record<string, TableProgress> = {}
    for (const { name } of followed.map(({ stream }) => stream)) {
      const progress = state.tables[name]
      if (!progress) continue
      if (!missed.has(name) || progress.status === 'following') tables[name] = progress
    }
    return { ...state, tables }
  }

  private followingThoughMissed(tables: Table[]) {
    const missed = new Set(this.request.missedChanges)
    return tables.filter(
      ({ stream }) =>
        missed.has(stream.name) && this.requireState().tables[stream.name]?.status === 'following',
    )
  }

  private async *snapshotsAfterChanges(
    db: Database,
    tables: Table[],
    missedFollowed: Table[],
    leaves: ReadonlyMap<string, PartitionLeaves>,
  ): AsyncGenerator<SourceReadMessage> {
    const changed = partitionedToResnapshot(leaves, tables, this.requireState().partitions)
    const afterChanges = tables.filter(
      (table) =>
        (missedFollowed.includes(table) || this.truncated.has(table) || changed.has(table)) &&
        !this.reshaped.has(table),
    )
    this.readFromStart(afterChanges)
    yield* this.snapshots(db, afterChanges, leaves)
  }

  private readFromStart(tables: Table[]) {
    for (const { stream } of tables) {
      this.requireState().tables[stream.name] = snapshotProgress(null, null)
    }
  }

  private async madeSlot(names: ReplicationNames): Promise<WalPosition> {
    const [made] = await this.requireReplication().rows<{ consistent_point: string }>(createSlot(names))
    if (!made) {
      throw new Error(`Postgres made the replication slot ${names.slot} but didn't say where it starts`)
    }
    return parseWalPosition(made.consistent_point)
  }

  private checkpoint(): SourceReadMessage {
    return { type: 'checkpoint', state: structuredClone(this.state) }
  }

  private async *readWhole(db: Database, tables: Table[]): AsyncGenerator<SourceReadMessage> {
    for (const table of tables) {
      yield { type: 'snapshot', stream: table.stream.name, from: 'start' }
      for await (const message of tableRead(this.ctx, db, table, { stream: table.stream, state: null })) {
        if (message.type === 'columns') {
          yield { type: 'columns', stream: table.stream.name, batch: message.batch }
        } else if (message.type === 'records') {
          yield { type: 'records', stream: table.stream.name, records: message.records }
        }
      }
    }
  }

  private async *snapshots(
    db: Database,
    tables: Table[],
    leaves: ReadonlyMap<string, PartitionLeaves>,
  ): AsyncGenerator<SourceReadMessage> {
    const state = this.requireState()
    for (const table of tables) {
      const progress = state.tables[table.stream.name]
      if (progress?.status === 'following') continue
      yield* this.snapshotOne(db, table, progress?.status === 'snapshot' ? progress : undefined, leaves)
    }
    state.lostSlot = null
  }

  private async *snapshotOne(
    db: Database,
    table: Table,
    progress: Extract<TableProgress, { status: 'snapshot' }> | undefined,
    leaves: ReadonlyMap<string, PartitionLeaves>,
  ): AsyncGenerator<SourceReadMessage> {
    const state = this.requireState()
    const { name } = table.stream
    const resumed = progress?.checkpoint ?? null
    const partitions = snapshotPartitionsFor(progress, leaves, name)
    if (resumed === null) state.tables[name] = snapshotProgress(null, partitions)
    yield { type: 'snapshot', stream: name, from: resumed === null ? 'start' : 'checkpoint' }
    for await (const message of tableRead(this.ctx, db, table, { stream: table.stream, state: resumed })) {
      if (message.type === 'columns') {
        yield { type: 'columns', stream: name, batch: message.batch }
      } else if (message.type === 'records') {
        yield { type: 'records', stream: name, records: message.records }
      } else if (message.type === 'checkpoint') {
        state.tables[name] = snapshotProgress(message.state, partitions)
        yield this.checkpoint()
      }
    }
    yield { type: 'snapshot-end', stream: name }
    state.tables[name] = { status: 'following' }
    state.partitions = withSnapshotLeaves(state.partitions, name, partitions)
    yield this.checkpoint()
  }

  private async readAgainIfChanged(table: Table | null) {
    if (!table) return
    const listedTable = {
      schema: table.schema,
      table: table.table,
      cursor: null,
      snapshotDays: 'off' as const,
    }
    const user = String(this.ctx.config.user)
    const landed = landedOf([table.stream])
    const { tables } = await readableTables(
      this.requireDb(),
      [listedTable],
      user,
      landed,
      'by logical replication',
    )
    const [now] = tables
    if (now && sameShape(now, table)) return
    this.reshaped.add(table)
    this.requireState().tables[table.stream.name] = snapshotProgress(null, null)
  }

  private readAgainTruncated(tables: (Table | null)[]) {
    for (const table of tables) {
      if (!table) continue
      this.truncated.add(table)
      this.requireState().tables[table.stream.name] = snapshotProgress(null, null)
    }
  }

  private async slotFree({ slot }: ReplicationNames) {
    const db = this.requireDb()
    const [timeout] = await db.rows<{ ms: number }>(
      `select setting::int as ms from pg_settings where name = 'wal_sender_timeout'`,
    )
    const senderTimeoutMs = timeout && timeout.ms > 0 ? timeout.ms : DEFAULT_SENDER_TIMEOUT_MS
    const deadline = Date.now() + senderTimeoutMs + BUSY_GRACE_MS
    for (let waitMs = FIRST_BUSY_WAIT_MS; ; waitMs = Math.min(waitMs * 2, MOST_BUSY_WAIT_MS)) {
      const [held] = await db.rows<{ pid: number | null }>(
        'select active_pid as pid from pg_replication_slots where slot_name = $1',
        [slot],
      )
      if (!held?.pid) return
      if (Date.now() + waitMs > deadline) throw new Error(slotBusy(slot, held.pid, senderTimeoutMs))
      await waitFor(this.ctx, waitMs, 'a busy replication slot')
    }
  }

  private async positionWithACommitPastIt() {
    const db = this.requireDb()
    await db.rows('begin')
    try {
      await db.rows('select txid_current()')
      const [current] = await db.rows<{ position: string }>(
        'select pg_current_wal_insert_lsn()::text as position',
      )
      await db.rows('commit')
      if (!current) throw new Error('Postgres returned no current WAL insert position')
      return parseWalPosition(current.position)
    } catch (error) {
      await db.rows('rollback').catch(() => {})
      throw error
    }
  }

  private async *changes(
    names: ReplicationNames,
    tables: Table[],
  ): AsyncGenerator<SourceReadMessage, Map<string, PartitionLeaves>> {
    const state = this.requireState()
    const leaves = await partitionLeavesByStream(this.requireDb(), tables)
    const until = await this.positionWithACommitPastIt()
    const from = parseWalPosition(state.position)
    await this.slotFree(names)
    const stream = ReplicationStream.start(this.requireReplication(), names.slot, names.publication, from)
    const acknowledged = new Acknowledged(from)
    const heard = this.request.committed[Symbol.asyncIterator]()
    const listening = (async () => {
      for (;;) {
        const next = await heard.next()
        if (next.done) return
        acknowledged.heard(positionOf(next.value))
        stream.acknowledge(acknowledged.at, false)
      }
    })()
    try {
      const reached = yield* this.applied(stream, acknowledged, new ChangedRows(tables), until)
      if (reached > parseWalPosition(state.position)) state.position = formatWalPosition(reached)
      yield this.checkpoint()
      await acknowledged.reached(parseWalPosition(state.position), this.ctx.signal)
      stream.acknowledge(acknowledged.at, false)
      await stream.end()
      return leaves
    } finally {
      void listening.catch(() => {})
    }
  }

  private async *applied(
    stream: ReplicationStream,
    acknowledged: Acknowledged,
    rows: ChangedRows,
    until: WalPosition,
  ): AsyncGenerator<SourceReadMessage, WalPosition> {
    return yield* applyWalChanges({
      ctx: this.ctx,
      db: this.requireDb(),
      state: this.requireState(),
      stream,
      acknowledged,
      rows,
      until,
      checkpoint: () => this.checkpoint(),
      onReshaped: (table) => this.readAgainIfChanged(table),
      onTruncated: (tables) => this.readAgainTruncated(tables),
    })
  }
}
