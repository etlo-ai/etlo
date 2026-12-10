import { afterEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import type { Engine } from '../../engine.ts'
import { cleanup, onCleanup, openTestEngine, owner, until } from '../../testing/harness.ts'
import { CliDownloads } from './downloads.ts'
import { noSignInTurns } from './fakes.ts'
import { type CliManifest, type CliRelease, currentPlatform } from './manifest.ts'

afterEach(cleanup)

const fakeCli = (name: string, version = '1.0.0') =>
  new TextEncoder().encode(`#!/bin/sh\necho "${name} ${version}"\n`)

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

const clis = { claude: { name: 'Claude', cli: 'Claude Code' }, chatgpt: { name: 'ChatGPT', cli: 'Codex' } }

function downloadServer(files: Record<string, Uint8Array>) {
  let release!: () => void
  const released = new Promise<void>((resolve) => (release = resolve))
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch(request) {
      const file = files[new URL(request.url).pathname]
      if (!file) return new Response('missing', { status: 404 })
      const half = Math.ceil(file.length / 2)
      const body = new ReadableStream<Uint8Array>({
        async start(controller) {
          controller.enqueue(file.slice(0, half))
          await released
          controller.enqueue(file.slice(half))
          controller.close()
        },
      })
      return new Response(body, { headers: { 'content-length': String(file.length) } })
    },
  })
  onCleanup(() => server.stop(true))
  return { url: (path: string) => `http://127.0.0.1:${server.port}${path}`, release }
}

function claudeRelease(
  url: string,
  bytes: Uint8Array,
  version = '1.0.0',
  oldestUsable = '1.0.0',
): CliRelease {
  const build = { url, sha256: sha256(bytes), size: bytes.length, executable: 'claude' }
  return {
    cli: 'claude-code',
    version,
    oldestUsable,
    builds: { [currentPlatform()]: build },
  }
}

async function cliFolder() {
  const dir = await mkdtemp(join(tmpdir(), 'etlo-cli-'))
  onCleanup(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function filesUnder(dir: string) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true })
  return entries.filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
}

async function setupOf(engine: Engine, id: string) {
  const { signIns } = await engine.agentSetup(owner)
  return signIns.find((signIn) => signIn.id === id)
}

test('a download reports its progress, then is verified and runs', async () => {
  const claude = fakeCli('claude')
  const server = downloadServer({ '/claude': claude })
  const manifest: CliManifest = { claude: claudeRelease(server.url('/claude'), claude) }
  const dir = await cliFolder()
  const engine = await openTestEngine({
    cli: { dir, manifest, codexHome: join(dir, 'codex-home'), ...noSignInTurns(dir) },
  })

  expect(await setupOf(engine, 'claude')).toEqual({ id: 'claude', state: 'not_downloaded' })
  await engine.downloadSignIn(owner, 'claude')
  const downloading = await until(
    () => setupOf(engine, 'claude'),
    (status) => status?.state === 'downloading' && status.received > 0,
  )
  expect(downloading).toEqual({
    id: 'claude',
    state: 'downloading',
    received: Math.ceil(claude.length / 2),
    total: claude.length,
  })

  server.release()
  const downloaded = await until(
    () => setupOf(engine, 'claude'),
    (status) => status?.state !== 'downloading',
  )
  expect(downloaded).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
  const executable = join(dir, 'claude-code', '1.0.0', 'claude')
  const run = Bun.spawnSync([executable])
  expect(run.stdout.toString()).toBe('claude 1.0.0\n')
  expect(await filesUnder(dir)).toEqual(
    expect.arrayContaining([executable, join(dir, 'claude-code', '1.0.0', '.verified')]),
  )
})

test('a download that does not match its checksum is refused and leaves nothing on disk', async () => {
  const claude = fakeCli('claude')
  const server = downloadServer({ '/claude': fakeCli('clauDE') })
  server.release()
  const manifest: CliManifest = { claude: claudeRelease(server.url('/claude'), claude) }
  const dir = await cliFolder()
  const engine = await openTestEngine({
    cli: { dir, manifest, codexHome: join(dir, 'codex-home'), ...noSignInTurns(dir) },
  })

  await engine.downloadSignIn(owner, 'claude')
  const failed = await until(
    () => setupOf(engine, 'claude'),
    (status) => status?.state !== 'downloading',
  )
  expect(failed).toEqual({
    id: 'claude',
    state: 'failed',
    message: expect.stringContaining("The Claude Code download didn't match the checksum"),
  })
  expect(await filesUnder(dir)).toEqual([])
})

test("ChatGPT's Codex is unpacked from its archive", async () => {
  const entry = 'codex-aarch64-apple-darwin'
  const archive = await new Bun.Archive(
    { [entry]: fakeCli('codex', '0.9.0'), 'README.md': 'not the program' },
    { compress: 'gzip' },
  ).bytes()
  const server = downloadServer({ '/codex.tar.gz': archive })
  server.release()
  const build = {
    url: server.url('/codex.tar.gz'),
    sha256: sha256(archive),
    size: archive.length,
    executable: 'codex',
    tarEntry: entry,
  }
  const chatgpt: CliRelease = {
    cli: 'codex',
    version: '0.9.0',
    oldestUsable: '0.9.0',
    builds: { [currentPlatform()]: build },
  }
  const dir = await cliFolder()
  const engine = await openTestEngine({
    cli: { dir, manifest: { chatgpt }, codexHome: join(dir, 'codex-home'), ...noSignInTurns(dir) },
  })

  await engine.downloadSignIn(owner, 'chatgpt')
  const downloaded = await until(
    () => setupOf(engine, 'chatgpt'),
    (status) => status?.state !== 'downloading',
  )
  expect(downloaded).toEqual({ id: 'chatgpt', state: 'downloaded', version: '0.9.0' })
  const folder = join(dir, 'codex', '0.9.0')
  expect(Bun.spawnSync([join(folder, 'codex')]).stdout.toString()).toBe('codex 0.9.0\n')
  const files = (await filesUnder(dir)).filter((path) => path.startsWith(folder))
  expect(files.sort()).toEqual([join(folder, '.verified'), join(folder, 'codex')])
})

test('a failed download is tried again when asked', async () => {
  const claude = fakeCli('claude')
  const files: Record<string, Uint8Array> = {}
  const server = downloadServer(files)
  server.release()
  const dir = await cliFolder()
  const engine = await openTestEngine({
    cli: {
      dir,
      manifest: { claude: claudeRelease(server.url('/claude'), claude) },
      codexHome: join(dir, 'codex-home'),
      ...noSignInTurns(dir),
    },
  })

  await engine.downloadSignIn(owner, 'claude')
  const failed = await until(
    () => setupOf(engine, 'claude'),
    (status) => status?.state !== 'downloading',
  )
  expect(failed).toEqual({ id: 'claude', state: 'failed', message: expect.stringContaining('404') })

  files['/claude'] = claude
  await engine.downloadSignIn(owner, 'claude')
  const downloaded = await until(
    () => setupOf(engine, 'claude'),
    (status) => status?.state !== 'downloading',
  )
  expect(downloaded).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
})

function downloadsOf(dir: string, manifest: CliManifest) {
  const downloads = new CliDownloads({ dir, manifest, clis })
  onCleanup(() => downloads.close())
  return downloads
}

async function claudeSetup(downloads: CliDownloads) {
  const statuses = await downloads.statuses()
  return statuses.find((status) => status.id === 'claude')
}

async function folderWithClaude1() {
  const dir = await cliFolder()
  const claude = fakeCli('claude')
  const server = downloadServer({ '/claude-1': claude })
  server.release()
  const earlier = new CliDownloads({
    dir,
    manifest: { claude: claudeRelease(server.url('/claude-1'), claude) },
    clis,
  })
  await earlier.start('claude')
  await until(
    () => claudeSetup(earlier),
    (status) => status?.state !== 'downloading',
  )
  await earlier.close()
  return dir
}

const output = (executable: string | null | undefined) =>
  executable ? Bun.spawnSync([executable]).stdout.toString() : null

test('a newer pinned version downloads in the background while turns keep running on the old one', async () => {
  const dir = await folderWithClaude1()
  const claude2 = fakeCli('claude', '2.0.0')
  const server = downloadServer({ '/claude-2': claude2 })
  const downloads = downloadsOf(dir, { claude: claudeRelease(server.url('/claude-2'), claude2, '2.0.0') })

  const turn = await downloads.hold('claude')
  expect(output(turn?.executable)).toBe('claude 1.0.0\n')
  await until(
    () => filesUnder(dir),
    (files) => files.includes(join(dir, 'claude-code', '2.0.0', 'download')),
  )
  expect(output(await downloads.executable('claude'))).toBe('claude 1.0.0\n')
  expect(await claudeSetup(downloads)).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
})

test('once the newer version is verified it is the one used and the old version folder is deleted', async () => {
  const dir = await folderWithClaude1()
  const claude2 = fakeCli('claude', '2.0.0')
  const server = downloadServer({ '/claude-2': claude2 })
  server.release()
  const downloads = downloadsOf(dir, { claude: claudeRelease(server.url('/claude-2'), claude2, '2.0.0') })

  const turn = await downloads.hold('claude')
  await turn?.release()
  const folder = join(dir, 'claude-code', '2.0.0')
  await until(
    () => filesUnder(dir),
    (files) => files.length === 2 && files.includes(join(folder, '.verified')),
  )

  expect((await filesUnder(dir)).sort()).toEqual([join(folder, '.verified'), join(folder, 'claude')])
  expect(output(await downloads.executable('claude'))).toBe('claude 2.0.0\n')
  const next = await downloads.hold('claude')
  expect(output(next?.executable)).toBe('claude 2.0.0\n')
  expect(await claudeSetup(downloads)).toEqual({ id: 'claude', state: 'downloaded', version: '2.0.0' })
})

test('the old version folder stays until the turn running on it ends', async () => {
  const dir = await folderWithClaude1()
  const claude2 = fakeCli('claude', '2.0.0')
  const server = downloadServer({ '/claude-2': claude2 })
  server.release()
  const downloads = downloadsOf(dir, { claude: claudeRelease(server.url('/claude-2'), claude2, '2.0.0') })

  const running = await downloads.hold('claude')
  await until(
    () => downloads.executable('claude'),
    (executable) => output(executable) === 'claude 2.0.0\n',
  )
  const next = await downloads.hold('claude')
  expect(output(next?.executable)).toBe('claude 2.0.0\n')
  expect(output(running?.executable)).toBe('claude 1.0.0\n')

  await running?.release()
  const old = join(dir, 'claude-code', '1.0.0')
  expect((await filesUnder(dir)).filter((file) => file.startsWith(old))).toEqual([])
})

test('two engines sharing the CLI folder: a download that fails leaves the version the other engine verified', async () => {
  const dir = await cliFolder()
  const claude = fakeCli('claude')
  const held = downloadServer({ '/claude': claude })
  const first = downloadsOf(dir, { claude: claudeRelease(held.url('/claude'), claude) })
  await first.start('claude')
  await until(
    () => claudeSetup(first),
    (status) => status?.state === 'downloading' && status.received > 0,
  )
  const served = downloadServer({ '/claude': claude })
  served.release()
  const second = downloadsOf(dir, { claude: claudeRelease(served.url('/claude'), claude) })
  await second.start('claude')
  await until(
    () => claudeSetup(second),
    (status) => status?.state !== 'downloading',
  )
  expect(await claudeSetup(second)).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })

  held.release()
  await first.settled('claude')

  const folder = join(dir, 'claude-code', '1.0.0')
  expect((await filesUnder(dir)).sort()).toEqual([join(folder, '.verified'), join(folder, 'claude')])
  expect(output(await first.executable('claude'))).toBe('claude 1.0.0\n')
  expect(await claudeSetup(first)).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
  expect(await claudeSetup(second)).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
})

test('an update that does not match its checksum leaves the old version in use and is tried again on the next turn', async () => {
  const dir = await folderWithClaude1()
  const claude2 = fakeCli('claude', '2.0.0')
  const files: Record<string, Uint8Array> = { '/claude-2': fakeCli('clauDE', '2.0.0') }
  const server = downloadServer(files)
  const downloads = downloadsOf(dir, { claude: claudeRelease(server.url('/claude-2'), claude2, '2.0.0') })
  const old = join(dir, 'claude-code', '1.0.0')

  const turn = await downloads.hold('claude')
  await turn?.release()
  await until(
    () => filesUnder(dir),
    (found) => found.includes(join(dir, 'claude-code', '2.0.0', 'download')),
  )
  server.release()
  await until(
    () => filesUnder(dir),
    (found) => found.every((file) => file.startsWith(old)),
  )
  expect(output(await downloads.executable('claude'))).toBe('claude 1.0.0\n')
  expect(await claudeSetup(downloads)).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })

  files['/claude-2'] = claude2
  const retried = await downloads.hold('claude')
  expect(output(retried?.executable)).toBe('claude 1.0.0\n')
  await retried?.release()
  await until(
    () => downloads.executable('claude'),
    (executable) => output(executable) === 'claude 2.0.0\n',
  )
})

function stallingServer(file: Uint8Array) {
  let stall = true
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    fetch() {
      if (!stall) return new Response(file)
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(file.slice(0, Math.ceil(file.length / 2)))
        },
      })
      return new Response(body, { headers: { 'content-length': String(file.length) } })
    },
  })
  onCleanup(() => server.stop(true))
  return { url: `http://127.0.0.1:${server.port}/claude`, recover: () => (stall = false) }
}

test('a download that stops receiving data fails, and Try again downloads it', async () => {
  const claude = fakeCli('claude')
  const server = stallingServer(claude)
  const dir = await cliFolder()
  const downloads = new CliDownloads({
    dir,
    manifest: { claude: claudeRelease(server.url, claude) },
    stallTimeoutMs: 100,
    clis,
  })
  onCleanup(() => downloads.close())

  await downloads.start('claude')
  const failed = await until(
    () => claudeSetup(downloads),
    (status) => status?.state !== 'downloading',
  )
  expect(failed).toEqual({
    id: 'claude',
    state: 'failed',
    message:
      'The Claude Code download stopped receiving data, so it was stopped. Check the connection and try again.',
  })
  expect(await filesUnder(dir)).toEqual([])

  server.recover()
  await downloads.start('claude')
  const downloaded = await until(
    () => claudeSetup(downloads),
    (status) => status?.state !== 'downloading',
  )
  expect(downloaded).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
})

async function downloadAsClaude1(bytes: Uint8Array) {
  const server = downloadServer({ '/claude': bytes })
  server.release()
  const dir = await cliFolder()
  const downloads = downloadsOf(dir, { claude: claudeRelease(server.url('/claude'), bytes) })
  await downloads.start('claude')
  const setup = await until(
    () => claudeSetup(downloads),
    (status) => status?.state !== 'downloading',
  )
  return { setup, files: await filesUnder(dir) }
}

test('a download that runs and reports the pinned version is verified', async () => {
  const reporting = new TextEncoder().encode(
    '#!/bin/sh\n[ "$1" = "--version" ] && echo "1.0.0 (Claude Code)"\n',
  )

  const { setup } = await downloadAsClaude1(reporting)

  expect(setup).toEqual({ id: 'claude', state: 'downloaded', version: '1.0.0' })
})

test("a download that matches its checksum but doesn't run is deleted", async () => {
  const broken = new TextEncoder().encode('#!/bin/sh\necho "dyld: Library not loaded" >&2\nexit 134\n')

  const { setup, files } = await downloadAsClaude1(broken)

  expect(setup).toEqual({
    id: 'claude',
    state: 'failed',
    message:
      "The downloaded Claude Code didn't run (dyld: Library not loaded), so it was deleted. Try again; if it keeps failing, use an API key.",
  })
  expect(files).toEqual([])
})

test('a download that reports another version than the pinned one is deleted', async () => {
  const { setup, files } = await downloadAsClaude1(fakeCli('claude', '1.0.01'))

  expect(setup).toEqual({
    id: 'claude',
    state: 'failed',
    message:
      'The downloaded Claude Code said it is claude 1.0.01, not version 1.0.0, so it was deleted. Try again; if it keeps failing, use an API key.',
  })
  expect(files).toEqual([])
})

test('a verified version below the oldest usable one is not run while the pinned one downloads', async () => {
  const dir = await folderWithClaude1()
  const claude2 = fakeCli('claude', '2.0.0')
  const server = downloadServer({ '/claude-2': claude2 })
  const manifest = { claude: claudeRelease(server.url('/claude-2'), claude2, '2.0.0', '2.0.0') }
  const downloads = downloadsOf(dir, manifest)

  const setup = await until(
    () => claudeSetup(downloads),
    (status) => status?.state === 'downloading' && status.received > 0,
  )
  expect(setup).toEqual({
    id: 'claude',
    state: 'downloading',
    received: Math.ceil(claude2.length / 2),
    total: claude2.length,
  })
  expect(await downloads.executable('claude')).toBeNull()
  expect(await downloads.hold('claude')).toBeNull()

  server.release()
  const old = join(dir, 'claude-code', '1.0.0')
  await until(
    () => filesUnder(dir),
    (found) => found.length > 0 && found.every((file) => !file.startsWith(old)),
  )
  expect(output(await downloads.executable('claude'))).toBe('claude 2.0.0\n')
  expect(await claudeSetup(downloads)).toEqual({ id: 'claude', state: 'downloaded', version: '2.0.0' })
})

async function codexWithHost(server: ReturnType<typeof downloadServer>, files: Record<string, Uint8Array>) {
  const codex = await new Bun.Archive({ 'codex-target': fakeCli('codex') }, { compress: 'gzip' }).bytes()
  const host = await new Bun.Archive({ 'host-target': fakeCli('host') }, { compress: 'gzip' }).bytes()
  files['/codex.tar.gz'] = codex
  files['/host.tar.gz'] = host
  const program = (path: string, bytes: Uint8Array, executable: string, tarEntry: string) => ({
    url: server.url(path),
    sha256: sha256(bytes),
    size: bytes.length,
    executable,
    tarEntry,
  })
  const build = {
    ...program('/codex.tar.gz', codex, 'codex', 'codex-target'),
    companions: [program('/host.tar.gz', host, 'codex-code-mode-host', 'host-target')],
  }
  const chatgpt: CliRelease = {
    cli: 'codex',
    version: '1.0.0',
    oldestUsable: '1.0.0',
    builds: { [currentPlatform()]: build },
  }
  return { chatgpt, total: codex.length + host.length }
}

async function chatgptSetup(downloads: CliDownloads) {
  const statuses = await downloads.statuses()
  return statuses.find((status) => status.id === 'chatgpt')
}

test("a CLI's companion program is downloaded and checked beside it before the version is verified", async () => {
  const files: Record<string, Uint8Array> = {}
  const server = downloadServer(files)
  server.release()
  const { chatgpt } = await codexWithHost(server, files)
  const dir = await cliFolder()
  const downloads = downloadsOf(dir, { chatgpt })

  await downloads.start('chatgpt')
  const setup = await until(
    () => chatgptSetup(downloads),
    (status) => status?.state !== 'downloading',
  )

  expect(setup).toEqual({ id: 'chatgpt', state: 'downloaded', version: '1.0.0' })
  const folder = join(dir, 'codex', '1.0.0')
  expect((await filesUnder(dir)).sort()).toEqual(
    [join(folder, '.verified'), join(folder, 'codex'), join(folder, 'codex-code-mode-host')].sort(),
  )
  expect(output(join(folder, 'codex-code-mode-host'))).toBe('host 1.0.0\n')
})

test('a companion that does not match its checksum fails the download and leaves nothing', async () => {
  const files: Record<string, Uint8Array> = {}
  const server = downloadServer(files)
  server.release()
  const { chatgpt } = await codexWithHost(server, files)
  files['/host.tar.gz'] = await new Bun.Archive(
    { 'host-target': fakeCli('HOST') },
    { compress: 'gzip' },
  ).bytes()
  const dir = await cliFolder()
  const downloads = downloadsOf(dir, { chatgpt })

  await downloads.start('chatgpt')
  const setup = await until(
    () => chatgptSetup(downloads),
    (status) => status?.state !== 'downloading',
  )

  expect(setup).toMatchObject({
    state: 'failed',
    message: expect.stringContaining("didn't match the checksum"),
  })
  expect(await filesUnder(dir)).toEqual([])
})

test('the pinned version verified before it had a companion is downloaded again, and is not run meanwhile', async () => {
  const files: Record<string, Uint8Array> = {}
  const server = downloadServer(files)
  const { chatgpt, total } = await codexWithHost(server, files)
  const dir = await cliFolder()
  const folder = join(dir, 'codex', '1.0.0')
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'codex'), fakeCli('codex'))
  const build = chatgpt.builds[currentPlatform()]!
  await writeFile(join(folder, '.verified'), JSON.stringify({ version: '1.0.0', sha256: build.sha256 }))
  const downloads = downloadsOf(dir, { chatgpt })

  const setup = await until(
    () => chatgptSetup(downloads),
    (status) => status?.state === 'downloading' && status.received > 0,
  )
  expect(setup).toMatchObject({ state: 'downloading', total })
  expect(await downloads.executable('chatgpt')).toBeNull()

  server.release()
  await until(
    () => chatgptSetup(downloads),
    (status) => status?.state === 'downloaded',
  )
  expect((await filesUnder(dir)).map((file) => basename(file)).sort()).toEqual([
    '.verified',
    'codex',
    'codex-code-mode-host',
  ])
})
