import { afterEach, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, onCleanup, openTestEngine, syncToEnd } from '../testing/harness.ts'
import { Workspace } from '../workspace/workspace.ts'
import { ConnectorPids } from './connector-pids.ts'

afterEach(cleanup)

test('a recorded pid the system has since given to another process is left alone', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-pids-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'connector-pids')
  const other = Bun.spawn(['sleep', '30'])
  onCleanup(() => other.kill())
  await writeFile(file, `${other.pid}\n`)

  new ConnectorPids(file).endLeftovers()
  // oxlint-disable-next-line etlo/no-sleep-in-tests -- a quiet period: a kill would have shown as the process's exit by now
  await Bun.sleep(100)

  expect(other.exitCode).toBeNull()
  expect(other.signalCode).toBeNull()
  expect(existsSync(file)).toBe(false)
})

test("an opening engine ends the leftovers before any connector of its own starts, so its first sync isn't ended with them", async () => {
  const root = await mkdtemp(join(tmpdir(), 'etlo-test-'))
  onCleanup(() => rm(root, { recursive: true, force: true }))
  const file = new Workspace(root).connectorPidsPath
  const leftover = Bun.spawn([
    process.execPath,
    '-e',
    'setInterval(() => {}, 60_000)',
    ...new ConnectorPids(file).marker,
  ])
  onCleanup(() => leftover.kill('SIGKILL'))
  await writeFile(file, `${leftover.pid}\n`)

  const engine = await openTestEngine({ root, subprocess: true })
  await leftover.exited

  expect(leftover.signalCode).toBe('SIGKILL')
  expect(await syncToEnd(engine, 'demo')).toMatchObject({ status: 'succeeded' })
})
