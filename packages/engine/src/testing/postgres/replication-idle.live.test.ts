import { afterEach, describe, expect, test } from 'bun:test'
import type { Engine } from '../../engine.ts'
import { cleanup, duckdbOf, onceForAllTests, openTestEngine, syncToEnd } from '../harness.ts'
import { databaseOfItsOwn, idleJustPastAWalSwitch, POSTGRES_VERSIONS } from './server.ts'
import { replicatedPostgres, replicatingIn } from './sources.ts'

const IDLE_SYNC_MS = 15_000

const IDLE_TEST_MS = 240_000

afterEach(cleanup)

const landed = (engine: Engine, id: string, table: string) =>
  duckdbOf(engine).rows<{ id: number; note: string | null; _deleted: boolean }>(
    `select id, note, _deleted from "${id}".${table} order by id`,
  )

describe.if(POSTGRES_VERSIONS.includes('19'))(
  'a server that switches to a new WAL file once it has been idle',
  () => {
    const database = onceForAllTests(() => databaseOfItsOwn('19', 'switching WAL files when idle'))

    test(
      'a sync that starts while the server is idle just past a switch applies what was committed and ends',
      async () => {
        const { superuser, settings } = await replicatingIn(await database(), 'lanterns')
        await superuser.unsafe(`insert into lanterns values (1, 'lit')`)
        const engine = await openTestEngine({ networkAccess: 'private' })
        const { id } = await replicatedPostgres(engine, settings, ['lanterns'])
        await superuser.unsafe(`update lanterns set note = 'out'`)
        await idleJustPastAWalSwitch(superuser)

        const syncing = syncToEnd(engine, id)
        syncing.catch(() => {})
        const outcome = await Promise.race([
          syncing,
          // oxlint-disable-next-line etlo/no-sleep-in-tests -- the stall this catches never ends on its own, so the sync gets a time limit of its own
          Bun.sleep(IDLE_SYNC_MS).then(() => ({ status: `still running after ${IDLE_SYNC_MS} ms` })),
        ])

        expect(outcome).toMatchObject({ status: 'succeeded', records: 1 })
        expect(await landed(engine, id, 'lanterns')).toEqual([{ id: 1, note: 'out', _deleted: false }])
      },
      IDLE_TEST_MS,
    )
  },
)
