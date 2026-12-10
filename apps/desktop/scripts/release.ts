import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { errorMessage } from '@etlo/connector-sdk'
import pkg from '../package.json'
import {
  addToChangelog,
  type Download,
  githubReleaseBody,
  mergeRange,
  type ReleaseNotes,
  writeReleaseNotes,
} from './release-notes'

const BUCKET = process.env.ETLO_R2_BUCKET ?? 'etlo-updates'
const PREFIX = process.env.ETLO_R2_PREFIX ?? 'mac'
const PUT_MIN_TIMEOUT_MS = 3 * 60_000
const PUT_SLOWEST_BYTES_PER_MS = 300
const PUT_ATTEMPTS = 3

const dryRun = process.argv.includes('--dry-run')
const skipBuild = process.argv.includes('--skip-build')
const optionalNotes = process.argv.includes('--optional-notes')
const pushBranch = process.argv.includes('--push-branch')
const withNotes = !skipBuild && !process.argv.includes('--no-notes')
const bump =
  dryRun || skipBuild || process.argv.includes('--no-bump')
    ? undefined
    : process.argv.includes('--major')
      ? 'major'
      : process.argv.includes('--minor')
        ? 'minor'
        : 'patch'
const root = new URL('..', import.meta.url).pathname
const release = join(root, 'release')
const manifestPath = join(root, 'package.json')
const changelogPath = join(root, '../../CHANGELOG.md')

interface Upload {
  feedUrl: string
  updateFiles: string[]
  dmgs: string[]
}

interface RunOptions {
  timeoutMs?: number
  signal?: AbortSignal
  env?: Record<string, string>
}

async function run(command: string[], options: RunOptions = {}) {
  const proc = Bun.spawn(command, {
    cwd: root,
    env: { ...process.env, ...options.env },
    stdio: ['inherit', 'inherit', 'inherit'],
    signal: options.signal,
  })
  let overdue = false
  function stop() {
    overdue = true
    proc.kill()
  }
  const timer = options.timeoutMs === undefined ? undefined : setTimeout(stop, options.timeoutMs)
  const code = await proc.exited
  clearTimeout(timer)
  const name = command.slice(0, 3).join(' ')
  if (options.signal?.aborted) throw new Error(`${name} was stopped`)
  if (overdue) throw new Error(`${name} didn't finish in time and was stopped`)
  if (code !== 0) throw new Error(`${name} failed`)
}

function nextVersion(version: string, part: 'major' | 'minor' | 'patch') {
  const [major, minor, patch] = version.split('.').map(Number) as [number, number, number]
  if (part === 'major') return `${major + 1}.0.0`
  if (part === 'minor') return `${major}.${minor + 1}.0`
  return `${major}.${minor}.${patch + 1}`
}

const engineManifestPath = join(root, '../../packages/engine/package.json')

async function writeVersion(from: string, to: string) {
  for (const path of [manifestPath, engineManifestPath]) {
    const text = await Bun.file(path).text()
    await Bun.write(path, text.replace(`"version": "${from}"`, `"version": "${to}"`))
  }
}

if (bump && (await Bun.$`git status --porcelain`.cwd(root).text()).trim()) {
  console.error(
    'Commit or stash your changes first, so the release matches a commit. (--no-bump skips this check.)',
  )
  process.exit(1)
}
const version = bump ? nextVersion(pkg.version, bump) : pkg.version
const notes = withNotes ? await notesOrExit() : undefined
if (bump) {
  console.log(`Releasing ${pkg.version} → ${version}`)
  await writeVersion(pkg.version, version)
}

const tag = `v${version}`
let dmgError: Error | undefined
let tagError: string | undefined
let githubError: string | undefined
let downloads: Download[] = []
try {
  if (!skipBuild) {
    await run(['bun', 'scripts/package.ts', '--release', '--no-dmg-notarization'], {
      env: { ETLO_RELEASE_NOTES: notes?.markdown ?? '' },
    })
  }
  const upload = await checkRelease()
  console.log(
    `${dryRun ? 'Would upload' : 'Uploading'} ${pkg.productName} ${version} to r2://${BUCKET}/${PREFIX}/ (feed ${upload.feedUrl})`,
  )
  const stopNotarizing = new AbortController()
  const notarized = settle(notarizeDmg(stopNotarizing.signal))
  try {
    await uploadFeed(upload)
  } catch (error) {
    stopNotarizing.abort()
    await notarized
    throw error
  }
  dmgError = await notarized
  if (!dmgError) dmgError = await settle(uploadDmgs(upload))
  if (!dmgError) downloads = upload.dmgs.map((name) => ({ name, url: publicUrl(upload.feedUrl, name) }))
} catch (error) {
  if (bump) await writeVersion(version, pkg.version)
  console.error((error as Error).message)
  process.exit(1)
}

if (bump) {
  // Bun: bun.lock records each workspace's version, and the next bun install rewrites one left behind.
  await Bun.$`bun install --lockfile-only`.cwd(root).quiet()
  const committed = ['package.json', '../../packages/engine/package.json', '../../bun.lock']
  if (notes) {
    await writeChangelog(notes)
    // git: `commit -- <path>` takes only tracked paths, and the first entry creates CHANGELOG.md.
    await Bun.$`git add ../../CHANGELOG.md`.cwd(root)
    committed.push('../../CHANGELOG.md')
  }
  await Bun.$`git commit -q -m ${`Release ${version}`} -- ${committed}`.cwd(root)
  await Bun.$`git tag ${tag}`.cwd(root)
  const pushFailure = await pushReleaseRef()
  if (!pushFailure) {
    console.log(
      pushBranch ? `Committed, tagged, and pushed ${tag} and main.` : `Committed, tagged and pushed ${tag}.`,
    )
    githubError = await publishGitHubRelease()
  } else {
    tagError = pushFailure
  }
}
if (tagError) console.error(tagError)
if (githubError) console.error(githubError)
if (dmgError) {
  console.error(
    [
      dmgError.message,
      `The update feed is live with ${version}, so installed apps will update, but the dmg for first installs isn't uploaded.`,
      'Finish it, without rebuilding, with: bun scripts/release.ts --skip-build --no-bump',
    ].join('\n'),
  )
  process.exit(1)
}
if (tagError || githubError) process.exit(1)

async function pushReleaseRef() {
  if (!pushBranch) {
    const pushed = await Bun.$`git push origin ${tag}`.cwd(root).nothrow()
    return pushed.exitCode === 0
      ? undefined
      : `Committed and tagged ${tag}, but pushing the tag failed; push it with: git push origin ${tag}`
  }
  const atomic = await Bun.$`git push --atomic origin HEAD:main ${tag}`.cwd(root).nothrow()
  if (atomic.exitCode === 0) return undefined
  const pushedTag = await Bun.$`git push origin ${tag}`.cwd(root).nothrow()
  if (pushedTag.exitCode !== 0) {
    return `Committed and tagged ${tag}, but pushing ${tag} and main failed; push them manually.`
  }
  const fetched = await Bun.$`git fetch origin main`.cwd(root).nothrow()
  const merged =
    fetched.exitCode === 0 ? await Bun.$`git merge --no-edit origin/main`.cwd(root).nothrow() : undefined
  const pushedMain =
    merged?.exitCode === 0 ? await Bun.$`git push origin HEAD:main`.cwd(root).nothrow() : undefined
  if (pushedMain?.exitCode === 0) return undefined
  return `Pushed tag ${tag}, but updating main failed because main moved during the build; merge ${tag} into main manually.`
}

async function publishGitHubRelease() {
  const bodyPath = join(release, 'github-release.md')
  const merges = notes ?? (await mergeRange(root, version))
  await Bun.write(bodyPath, githubReleaseBody({ notes: notes?.markdown, merges, downloads }))
  const title = `${pkg.productName} ${version}`
  const command = ['gh', 'release', 'create', tag, '--verify-tag', '--title', title, '--notes-file', bodyPath]
  const created = await Bun.$`${command}`.cwd(root).nothrow()
  if (created.exitCode === 0) {
    console.log(`Made the GitHub release for ${tag}.`)
    return undefined
  }
  return `Making the GitHub release for ${tag} failed (is \`gh\` logged in?); make it with: gh release create ${tag} --verify-tag --title '${title}' --notes-file '${bodyPath}'`
}

function publicUrl(feedUrl: string, file: string) {
  return `${feedUrl.replace(/\/$/, '')}/${encodeURIComponent(file)}`
}

async function notesOrExit() {
  if (optionalNotes && process.env.CI && !process.env.OPENAI_API_KEY?.trim()) {
    console.log('OPENAI_API_KEY is not set; skipping AI release notes.')
    return undefined
  }
  try {
    const notesVersion = dryRun ? nextVersion(pkg.version, 'patch') : version
    return await writeReleaseNotes(root, notesVersion)
  } catch (error) {
    if (optionalNotes) {
      console.error(`${errorMessage(error)}\nContinuing without AI release notes (--optional-notes).`)
      return undefined
    }
    console.error(errorMessage(error))
    process.exit(1)
  }
}

async function writeChangelog(notes: ReleaseNotes) {
  const file = Bun.file(changelogPath)
  const existing = (await file.exists()) ? await file.text() : undefined
  await Bun.write(changelogPath, addToChangelog(existing, version, localDate(), notes.markdown))
}

function localDate() {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

async function settle(step: Promise<void>) {
  try {
    await step
    return undefined
  } catch (error) {
    return error as Error
  }
}

async function checkRelease() {
  const files = await readdir(release)
  const manifest = files.includes('latest-mac.yml')
    ? await Bun.file(join(release, 'latest-mac.yml')).text()
    : undefined
  if (!manifest) {
    throw new Error('release/latest-mac.yml is missing; was the app packaged with --release and a feed URL?')
  }

  const feed = await Bun.file(
    join(release, `mac-${process.arch}/${pkg.productName}.app/Contents/Resources/app-update.yml`),
  ).text()
  const feedUrl = feed.match(/^url: (.+)$/m)?.[1]?.trim()
  if (!feedUrl?.replace(/\/$/, '').endsWith(`/${PREFIX}`)) {
    throw new Error(`The app's feed (${feedUrl}) doesn't end in /${PREFIX}`)
  }
  if (!manifest.includes(`version: ${version}\n`)) {
    throw new Error(`latest-mac.yml isn't for version ${version}`)
  }
  if (notes && !/^releaseNotes:/m.test(manifest)) {
    throw new Error(
      "latest-mac.yml has no releaseNotes, so installed apps wouldn't get this release's notes. Check that package.ts still sets releaseInfo from ETLO_RELEASE_NOTES, or release without notes with --no-notes.",
    )
  }

  const updateFiles = files.filter((f) => /\.zip(\.blockmap)?$/.test(f)).sort()
  const dmgs = files.filter((f) => f.endsWith('.dmg')).sort()
  for (const [, rawUrl] of manifest.matchAll(/^\s+- url: (.+)$/gm)) {
    const file = rawUrl?.trim()
    if (!file || !updateFiles.includes(file)) {
      throw new Error(`latest-mac.yml lists ${rawUrl}, which isn't in release/`)
    }
  }
  if (dmgs.length === 0) throw new Error('release/ has no dmg; was the app packaged with --release?')
  return { feedUrl, updateFiles, dmgs }
}

async function notarizeDmg(signal: AbortSignal) {
  const command = ['bun', 'scripts/package.ts', '--notarize-dmg']
  console.log(`${dryRun ? 'Would run' : 'Running'} ${command.join(' ')} alongside the feed upload`)
  if (!dryRun) await run(command, { signal })
}

async function uploadFeed(upload: Upload) {
  for (const file of upload.updateFiles) await put(file, 'public, max-age=31536000, immutable')
  await put('latest-mac.yml', 'no-cache')
}

async function uploadDmgs(upload: Upload) {
  for (const file of upload.dmgs) await put(file, 'public, max-age=31536000, immutable')
}

async function put(file: string, cacheControl: string) {
  const command = putCommand(file, cacheControl)
  console.log(command.map((arg) => (/[\s;]/.test(arg) ? `'${arg}'` : arg)).join(' '))
  if (dryRun) return
  const timeoutMs = putTimeout(Bun.file(join(release, file)).size)
  for (let attempt = 1; ; attempt++) {
    try {
      await run(command, { timeoutMs })
      return
    } catch (error) {
      const reason = (error as Error).message
      if (attempt === PUT_ATTEMPTS) {
        throw new Error(
          `Uploading ${file} failed ${PUT_ATTEMPTS} times (last: ${reason}). Check your network and \`bunx wrangler whoami\`.`,
          { cause: error },
        )
      }
      console.error(`Uploading ${file}: ${reason}; retrying (${attempt + 1}/${PUT_ATTEMPTS})`)
      await Bun.sleep(attempt * 5_000)
    }
  }
}

function putTimeout(bytes: number) {
  return Math.max(PUT_MIN_TIMEOUT_MS, Math.ceil(bytes / PUT_SLOWEST_BYTES_PER_MS))
}

function putCommand(file: string, cacheControl: string) {
  const contentTypes: Record<string, string> = {
    zip: 'application/zip',
    dmg: 'application/x-apple-diskimage',
    blockmap: 'application/octet-stream',
    yml: 'text/yaml',
  }
  const extension = file.split('.').at(-1)
  const contentType = extension ? contentTypes[extension] : undefined
  if (!contentType) throw new Error(`Unknown release artifact extension for ${file}`)
  return [
    'bunx',
    'wrangler',
    'r2',
    'object',
    'put',
    `${BUCKET}/${PREFIX}/${file}`,
    '--file',
    join(release, file),
    '--content-type',
    contentType,
    '--cache-control',
    cacheControl,
    '--remote',
  ]
}
