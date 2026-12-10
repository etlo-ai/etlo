import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { MetaDatabase } from '../db/meta/index.ts'
import { TestBrowserHost } from '../testing/browser-host.ts'
import { cleanup, onCleanup, recordingLogger, silentLogger, until } from '../testing/harness.ts'
import { BrowserHosts } from './browser-hosts.ts'
import type { NetworkRules } from './protocol.ts'

afterEach(cleanup)

const rules: NetworkRules = {
  hosts: [{ host: 'localhost', kind: 'fixed' }],
  scriptHosts: [],
  posts: {},
  allowPrivateNetwork: true,
  networkAccess: 'public',
}

async function openMeta() {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-browser-hosts-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  const meta = MetaDatabase.open(join(dir, 'meta.sqlite'))
  onCleanup(() => meta.close())
  return meta
}

test('a partition marked for forgetting stays marked when a page opens in it again, and the next host to connect forgets it', async () => {
  const meta = await openMeta()
  const hosts = new BrowserHosts(meta.partitions, silentLogger)

  await hosts.forget('invoices')
  hosts.page({ partition: 'invoices', rules })
  expect(meta.partitions.partitions()).toEqual([{ partition: 'invoices', forget: true }])

  const host = new TestBrowserHost()
  hosts.connect(host)
  await until(
    () => meta.partitions.partitions(),
    (partitions) => partitions.length === 0,
  )
  expect(host.forgotten).toEqual(['invoices'])
})

test('a meta store that refuses its writes still lets the connected host forget the partition, and neither forgetting nor opening a page rejects', async () => {
  const meta = await openMeta()
  const { log, lines } = recordingLogger()
  const hosts = new BrowserHosts(meta.partitions, log)
  const host = new TestBrowserHost()
  hosts.connect(host)
  meta.close()

  await hosts.forget('invoices')
  await hosts.forgetOrphanedTests(async () => false)
  hosts.page({ partition: 'payroll', rules })

  expect(host.forgotten).toEqual(['invoices'])
  expect(lines.map(({ level }) => level)).toEqual(['warn', 'warn', 'warn'])
  expect(lines[0]!.message).toContain('invoices')
})
