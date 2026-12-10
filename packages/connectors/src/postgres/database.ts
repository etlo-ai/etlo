import type { Duplex } from 'node:stream'
import { readFileSync } from 'node:fs'
import type { Socket } from 'node:net'
import pg from 'pg'
import { to as copyTo } from 'pg-copy-streams'
import type { ConnectorContext, DialAddress } from '@etlo/connector-sdk'
import {
  driverTls,
  tlsFailureMessage,
  tlsFailureOf,
  type DriverTls,
  type TlsFailure,
} from '@etlo/connector-sdk/tls'
import { CopyBinaryReader, type BinaryBatchResult, type BinaryColumnSpec } from './copy-binary.ts'
import { CopyTextRows, type CopyRow } from './copy-text.ts'
import { copyBoth } from './pg-copy-both.ts'

export const APPLICATION_NAME = 'Etlo'

const CATALOG_STATEMENT_MS = 30_000

const READ_STATEMENT_MS = 60 * 60_000

const LOCK_WAIT_MS = 10_000

const IDLE_IN_TRANSACTION_MS = 60_000

export const SIGN_IN_WAIT_MS = 30_000

const answeredNothing = ({ host, port }: DialAddress) =>
  `${host}:${port} accepted the connection but answered nothing within ${SIGN_IN_WAIT_MS / 1_000} s: check that ` +
  'it is a Postgres server, and that nothing between this machine and it holds the connection'

const SESSION_SETTINGS: Record<string, string> = {
  default_transaction_read_only: 'on',
  row_security: 'off',
  TimeZone: 'UTC',
  DateStyle: 'ISO',
  IntervalStyle: 'postgres',
  bytea_output: 'hex',
  extra_float_digits: '3',
}

const CANCEL_REQUEST_CODE = 80877102

const CANCEL_REQUEST_BYTES = 16

const NO_TLS_ON_THE_SERVER = 'The server does not support SSL connections'

export class TlsFailed extends Error {
  override readonly name = 'TlsFailed'
}

export const tlsOf = (ctx: ConnectorContext, address: DialAddress) =>
  driverTls(ctx.config, address.host, (path) => readFileSync(path, 'utf8'))

interface Handshake {
  secured: boolean
  error: unknown
}

function watchedHandshake(client: pg.Client): Handshake {
  const handshake: Handshake = { secured: false, error: null }
  client.connection.once('sslconnect', () => {
    const secure = client.connection.stream
    secure.once('secureConnect', () => {
      handshake.secured = true
    })
    secure.once('error', (error) => {
      handshake.error ??= error
    })
  })
  return handshake
}

function tlsFailureIn(error: unknown, handshake: Handshake): TlsFailure | null {
  if (error instanceof Error && error.message === NO_TLS_ON_THE_SERVER) return { kind: 'no-tls' }
  const failure = tlsFailureOf(error) ?? tlsFailureOf(handshake.error)
  if (failure || handshake.secured) return failure
  const detail = handshake.error ?? error
  return { kind: 'handshake', detail: detail instanceof Error ? detail.message : String(detail) }
}

const startupOptions = () =>
  Object.entries(SESSION_SETTINGS)
    .map(([name, value]) => `-c ${name}=${value}`)
    .join(' ')

function connectedAlready(stream: Duplex) {
  const socket = stream as Partial<Socket> & Duplex
  return Object.assign(stream, {
    connect: () => {
      process.nextTick(() => stream.emit('connect'))
      return stream
    },
    setNoDelay: socket.setNoDelay?.bind(socket) ?? (() => stream),
    setKeepAlive: socket.setKeepAlive?.bind(socket) ?? (() => stream),
  })
}

export function settingOf(ctx: ConnectorContext, key: string, label: string) {
  const value = ctx.config[key]
  if (value === undefined || value === null || value === '') throw new Error(`Postgres needs its ${label}`)
  return String(value)
}

export function addressOf(ctx: ConnectorContext): DialAddress {
  const port = Number(settingOf(ctx, 'port', 'port'))
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(`Port ${port} isn't a port number`)
  }
  return { host: settingOf(ctx, 'host', 'host'), port }
}

export type Connection = 'queries' | 'replication'

const REPLICATION_STATEMENT_MS = 0

export class Database {
  private cancelled: Promise<void> | null = null
  private readTimeoutSet = false

  private constructor(
    private readonly ctx: ConnectorContext,
    private readonly address: DialAddress,
    private readonly client: pg.Client,
  ) {}

  static async open(ctx: ConnectorContext, connection: Connection = 'queries') {
    ctx.signal.throwIfAborted()
    const address = addressOf(ctx)
    const tls = tlsOf(ctx, address)
    return Database.signedIn(ctx, address, tls, await ctx.dial(address), connection)
  }

  static async signedIn(
    ctx: ConnectorContext,
    address: DialAddress,
    tls: DriverTls,
    stream: Duplex,
    connection: Connection = 'queries',
  ) {
    const client = new pg.Client({
      ...address,
      database: settingOf(ctx, 'database', 'database'),
      user: settingOf(ctx, 'user', 'user'),
      password: () => ctx.secrets.password ?? '',
      application_name: APPLICATION_NAME,
      statement_timeout: connection === 'replication' ? REPLICATION_STATEMENT_MS : CATALOG_STATEMENT_MS,
      ...(connection === 'replication' ? { replication: 'database' } : {}),
      lock_timeout: LOCK_WAIT_MS,
      idle_in_transaction_session_timeout: IDLE_IN_TRANSACTION_MS,
      options: startupOptions(),
      ssl: tls.setting === 'off' ? false : tls.options,
      stream: () => connectedAlready(stream),
    })
    const database = new Database(ctx, address, client)
    client.on('error', () => {})
    const handshake = watchedHandshake(client)
    const waited = { tooLong: false }
    const silent = setTimeout(() => {
      waited.tooLong = true
      stream.destroy()
    }, SIGN_IN_WAIT_MS)
    const aborted = () => stream.destroy()
    ctx.signal.addEventListener('abort', aborted, { once: true })
    try {
      await client.connect()
    } catch (error) {
      stream.destroy()
      ctx.signal.throwIfAborted()
      if (waited.tooLong) throw new Error(answeredNothing(address), { cause: error })
      const failure = tls.setting === 'off' ? null : tlsFailureIn(error, handshake)
      if (failure) throw new TlsFailed(tlsFailureMessage(failure, tls, address), { cause: error })
      throw error
    } finally {
      clearTimeout(silent)
      ctx.signal.removeEventListener('abort', aborted)
    }
    ctx.signal.addEventListener(
      'abort',
      () => {
        database.cancelled ??= database.cancel()
      },
      { once: true },
    )
    return database
  }

  async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.client.query(sql, params)).rows as T[]
  }

  async *copyRows(select: string, batchRows: number): AsyncGenerator<CopyRow[]> {
    if (!this.readTimeoutSet) {
      await this.client.query(`set statement_timeout = ${READ_STATEMENT_MS}`)
      this.readTimeoutSet = true
    }
    this.ctx.waitingUntil?.(Date.now() + READ_STATEMENT_MS)
    const parsed = new CopyTextRows()
    const copy = this.client.query(copyTo(`copy (${select}) to stdout`))
    let batch: CopyRow[] = []
    for await (const chunk of copy as AsyncIterable<Buffer>) {
      const rows = parsed.push(chunk)
      if (batch.length === 0 && rows.length >= batchRows) {
        yield rows
        continue
      }
      for (const row of rows) batch.push(row)
      if (batch.length >= batchRows) {
        yield batch
        batch = []
      }
    }
    parsed.end()
    if (batch.length) yield batch
  }

  async *copyBinaryBatches(
    select: string,
    specs: readonly BinaryColumnSpec[],
    batchRows: number,
    extractLastRow: boolean,
  ): AsyncGenerator<BinaryBatchResult> {
    if (!this.readTimeoutSet) {
      await this.client.query(`set statement_timeout = ${READ_STATEMENT_MS}`)
      this.readTimeoutSet = true
    }
    this.ctx.waitingUntil?.(Date.now() + READ_STATEMENT_MS)
    const reader = new CopyBinaryReader(specs, batchRows, extractLastRow)
    const copy = this.client.query(copyTo(`copy (${select}) to stdout (format binary)`))
    for await (const chunk of copy as AsyncIterable<Buffer>) {
      for (const batch of reader.push(chunk)) yield batch
    }
    const tail = reader.end()
    if (tail !== null) yield tail
  }

  async approved(statement: string) {
    try {
      await this.client.query(`begin read write; ${statement}; commit`)
    } catch (error) {
      await this.client.query('rollback').catch(() => {})
      throw error
    }
  }

  copyBoth(command: string): Duplex {
    return this.client.query(copyBoth(command, { alignOnCopyDataFrame: true, readableObjectMode: true }))
  }

  escapeIdentifier(name: string) {
    return this.client.escapeIdentifier(name)
  }

  async close() {
    await this.cancelled
    await this.client.end().catch(() => {})
  }

  private async cancel() {
    // oxlint-disable-next-line etlo/no-double-cast -- pg Client keeps processID and secretKey off its public types
    const { processID, secretKey } = this.client as unknown as {
      processID: number | null
      secretKey: number | null
    }
    if (processID === null || secretKey === null) return
    const request = Buffer.alloc(CANCEL_REQUEST_BYTES)
    request.writeInt32BE(CANCEL_REQUEST_BYTES, 0)
    request.writeInt32BE(CANCEL_REQUEST_CODE, 4)
    request.writeInt32BE(processID, 8)
    request.writeInt32BE(secretKey, 12)
    const socket = await this.ctx.dial(this.address).catch(() => null)
    if (!socket) return
    await new Promise<void>((resolve) => {
      socket.once('close', () => resolve())
      socket.once('error', () => resolve())
      socket.end(request)
    })
  }
}
