import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from '../package.json'

const UPDATE_URL = process.env.ETLO_UPDATE_URL ?? 'https://pub-61bfba5528d349be956d6008fad9f6b5.r2.dev/mac'
// electron-builder: mac.identity takes the certificate's name without its "Developer ID Application: " prefix.
const SIGNING_IDENTITY = process.env.ETLO_SIGNING_IDENTITY
const NOTARY_PROFILE = process.env.ETLO_NOTARY_PROFILE ?? 'etlo'
const NOTARY_KEYCHAIN =
  process.env.ETLO_NOTARY_KEYCHAIN ?? join(homedir(), 'Library/Keychains/login.keychain-db')

const isRelease = process.argv.includes('--release')
const ENGINE_READY = 'ETLO_READY'
const ENGINE_CHECK_TIMEOUT_MS = 120_000
const isMac = process.platform === 'darwin'
const root = new URL('..', import.meta.url).pathname
const engineRoot = join(root, '../../packages/engine')
const release = join(root, 'release')
const staged = join(release, 'app')
const SCRIPT_CHECK = {
  id: 'script_check',
  name: 'Script check',
  hosts: ['example.com'],
  baseUrl: 'https://example.com',
  streams: [
    {
      name: 'item',
      script: 'item.js',
      records: 'data',
      primaryKey: ['id'],
      schema: { type: 'object', properties: { id: { type: 'integer' } } },
    },
  ],
}
const SCRIPT_CHECK_SOURCE = 'export default async function* read() {\n  yield { data: [{ id: 1 }] }\n}\n'

const notarizesDmgOnly = process.argv.includes('--notarize-dmg')
if (isMac && isRelease && !SIGNING_IDENTITY) {
  console.error(
    'Set ETLO_SIGNING_IDENTITY to your Developer ID Application certificate name (without the "Developer ID Application: " prefix) before running a release build.',
  )
  process.exit(1)
}
if (isMac && (isRelease || notarizesDmgOnly)) await checkNotaryProfile()
if (notarizesDmgOnly) {
  await notarizeDmg()
  process.exit(0)
}

async function run(command: string[], cwd: string, env?: Record<string, string>) {
  const proc = Bun.spawn(command, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['inherit', 'inherit', 'inherit'],
  })
  if ((await proc.exited) !== 0) process.exit(1)
}

await run(['bun', 'scripts/build.ts'], engineRoot)
await run(['bun', 'run', 'build'], root)

await rm(release, { recursive: true, force: true })
await mkdir(staged, { recursive: true })
await cp(join(root, 'dist'), join(staged, 'dist'), { recursive: true })
await cp(join(root, 'dist-electron'), join(staged, 'dist-electron'), { recursive: true })
await writeFile(
  join(staged, 'package.json'),
  JSON.stringify(
    { name: 'etlo', productName: pkg.productName, version: pkg.version, type: 'module', main: pkg.main },
    null,
    2,
  ),
)

const localMac = { identity: '-', hardenedRuntime: false, notarize: false }
const releaseMac = {
  identity: SIGNING_IDENTITY,
  hardenedRuntime: true,
  // electron-builder: the app's own executable gets entitlements, every nested executable entitlementsInherit.
  entitlements: join(root, 'resources/entitlements.mac.plist'),
  entitlementsInherit: join(root, 'resources/entitlements.mac.inherit.plist'),
}

const electronFuses = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
  enableCookieEncryption: true,
  grantFileProtocolExtraPrivileges: true,
}
// Squirrel: an update installs only if its signature satisfies the installed app's, which an ad-hoc build's never does.
const feed = isRelease && UPDATE_URL ? UPDATE_URL : undefined

const config = {
  appId: 'dev.etlo.desktop',
  productName: pkg.productName,
  electronVersion: (await import('electron/package.json')).version,
  electronFuses,
  directories: { app: staged, output: release },
  icon: join(root, 'resources/icon.png'),
  files: ['package.json', 'dist/**', 'dist-electron/**', '!**/node_modules/**'],
  npmRebuild: false,
  extraResources: [
    { from: join(engineRoot, 'dist'), to: 'engine' },
    // electron-builder: a file set leaves out the node_modules at the root of its `from`.
    { from: join(engineRoot, 'dist/node_modules'), to: 'engine/node_modules' },
    // Electron: only Electron's own fs reads inside app.asar, so the Bun sidecar serves this copy (--ui).
    { from: join(root, 'dist'), to: 'ui' },
  ],
  // electron-builder: a publish config writes latest-mac.yml beside the artifacts and app-update.yml into the app.
  publish: feed ? { provider: 'generic', url: feed } : null,
  ...(feed && process.env.ETLO_RELEASE_NOTES
    ? { releaseInfo: { releaseNotes: process.env.ETLO_RELEASE_NOTES } }
    : {}),
  // Squirrel: an update installs from the zip; the dmg is for first installs.
  mac: {
    target: ['dmg', 'zip'],
    category: 'public.app-category.business',
    extendInfo: {
      NSLocalNetworkUsageDescription: 'Etlo finds and shares engines on your local network.',
      NSBonjourServices: ['_etlo._tcp'],
    },
    ...(isRelease ? releaseMac : localMac),
  },
  dmg: { sign: isRelease, writeUpdateInfo: false },
  win: { target: 'nsis' },
  linux: { target: 'AppImage' },
}
await writeFile(join(release, 'builder.json'), JSON.stringify(config, null, 2))
await run(
  ['bunx', 'electron-builder', '--config', join(release, 'builder.json'), '--publish', 'never'],
  root,
  // electron-builder: with APPLE_KEYCHAIN_PROFILE set, it notarizes and staples the .app.
  isRelease
    ? { APPLE_KEYCHAIN_PROFILE: NOTARY_PROFILE, APPLE_KEYCHAIN: NOTARY_KEYCHAIN }
    : { CSC_IDENTITY_AUTO_DISCOVERY: 'false' },
)

if (isMac) await checkEngineStarts()
if (isRelease && isMac && !process.argv.includes('--no-dmg-notarization')) await notarizeDmg()

async function checkEngineStarts() {
  const [app] = await Array.fromAsync(
    new Bun.Glob('mac*/*.app').scan({ cwd: release, absolute: true, onlyFiles: false }),
  )
  if (!app) throw new Error('release/ has no packaged .app to check')
  const engineDir = join(app, 'Contents/Resources/engine')
  const scratch = await mkdtemp(join(tmpdir(), 'etlo-engine-check-'))
  const workspace = join(scratch, 'workspace')
  const args = ['--workspace', workspace, '--port', '0', '--secrets-key-file', join(scratch, 'key')]
  const proc = Bun.spawn([join(engineDir, 'etlo-engine'), ...args], {
    cwd: engineDir,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const timer = setTimeout(() => proc.kill(), ENGINE_CHECK_TIMEOUT_MS)
  const ready = await readyLine(proc.stdout)
  const connectorProblem = ready === null ? null : await connectorProblemOf(ready, workspace)
  clearTimeout(timer)
  proc.kill()
  const stderr = await new Response(proc.stderr).text()
  await rm(scratch, { recursive: true, force: true })
  if (ready === null) {
    console.error(lastLines(stderr, 15))
    throw new Error(
      `The packaged engine in ${app} did not start; its output is above. Nothing was published.`,
    )
  }
  if (connectorProblem !== null) {
    console.error(lastLines(stderr, 15))
    throw new Error(
      `The packaged engine in ${app} started but couldn't run a connector in its own process ` +
        `(${connectorProblem}); its log is above. Nothing was published.`,
    )
  }
  console.log('The packaged engine starts and runs a connector, and a stream script, in its own process.')
}

function lastLines(text: string, count: number) {
  return text.trim().split('\n').slice(-count).join('\n')
}

async function readyLine(stdout: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  let output = ''
  for await (const chunk of stdout) {
    output += decoder.decode(chunk, { stream: true })
    const line = output
      .split('\n')
      .find((text, i, lines) => text.startsWith(ENGINE_READY) && i < lines.length - 1)
    if (line !== undefined) return line
  }
  return null
}

async function connectorProblemOf(ready: string, workspace: string) {
  const demo = await connectorTestProblem(ready, 'demo')
  if (demo !== null) return `the demo connector: ${demo}`
  const folder = join(workspace, 'connectors', SCRIPT_CHECK.id)
  await mkdir(folder, { recursive: true })
  await writeFile(join(folder, 'connector.json'), JSON.stringify(SCRIPT_CHECK))
  await writeFile(join(folder, 'item.js'), SCRIPT_CHECK_SOURCE)
  const script = await connectorTestProblem(ready, SCRIPT_CHECK.id)
  return script === null ? null : `a connector with a stream script: ${script}`
}

async function connectorTestProblem(ready: string, id: string) {
  const { url, token } = JSON.parse(ready.slice(ENGINE_READY.length + 1)) as { url: string; token: string }
  try {
    const response = await fetch(`${url}/api/connectors/${id}/test`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
    })
    const body = (await response.json()) as { status?: string; result?: { ok: boolean } }
    if (body.status === 'tested' && body.result?.ok) return null
    return JSON.stringify(body).slice(0, 500)
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
}

async function checkNotaryProfile() {
  // macOS: show-keychain-info prints the lock settings to stderr, e.g. `Keychain "…" no-timeout`.
  const lockSettings = await Bun.$`security show-keychain-info ${NOTARY_KEYCHAIN}`.quiet().nothrow()
  const settings = lockSettings.stderr.toString()
  if (!settings.includes('no-timeout') || settings.includes('lock-on-sleep')) {
    console.error(settings.trim())
    console.error(
      `${NOTARY_KEYCHAIN} locks itself after a while or on sleep, so notarization could fail ` +
        `minutes into the build. Turn its auto-lock off in Keychain Access (Change Settings for Keychain "login").`,
    )
    process.exit(1)
  }
  const check =
    await Bun.$`xcrun notarytool history --keychain-profile ${NOTARY_PROFILE} --keychain ${NOTARY_KEYCHAIN}`
      .quiet()
      .nothrow()
  if (check.exitCode === 0) return
  console.error(check.stderr.toString().trim() || check.stdout.toString().trim())
  console.error(
    `notarytool can't use the "${NOTARY_PROFILE}" profile from ${NOTARY_KEYCHAIN}. Store it there with:\n` +
      `  xcrun notarytool store-credentials ${NOTARY_PROFILE} --key AuthKey_XXXX.p8 --key-id XXXX --issuer <issuer-id> --keychain ${NOTARY_KEYCHAIN}`,
  )
  process.exit(1)
}

async function notarizeDmg() {
  const [dmg] = await Array.fromAsync(new Bun.Glob('*.dmg').scan({ cwd: release, absolute: true }))
  if (!dmg) throw new Error('release/ has no dmg; package it first with --release')
  const stapled = await Bun.$`xcrun stapler validate ${dmg}`.quiet().nothrow()
  if (stapled.exitCode === 0) {
    console.log('The dmg is already notarized and stapled.')
    return
  }
  const proc = Bun.spawn(
    [
      'xcrun',
      'notarytool',
      'submit',
      dmg,
      '--keychain-profile',
      NOTARY_PROFILE,
      '--keychain',
      NOTARY_KEYCHAIN,
      '--wait',
      '--output-format',
      'json',
    ],
    { stdout: 'pipe', stderr: 'inherit' },
  )
  process.on('SIGTERM', () => {
    proc.kill()
    process.exit(143)
  })
  const result = JSON.parse(await new Response(proc.stdout).text())
  if ((await proc.exited) !== 0 || result.status !== 'Accepted') {
    console.error(
      `dmg notarization failed: ${result.status}. See: xcrun notarytool log ${result.id} --keychain-profile ${NOTARY_PROFILE} --keychain ${NOTARY_KEYCHAIN}`,
    )
    process.exit(1)
  }
  await run(['xcrun', 'stapler', 'staple', dmg], release)
}
