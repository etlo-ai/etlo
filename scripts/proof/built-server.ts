import { existsSync } from 'node:fs'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DEV_TOKEN } from '../dev-isolated'

interface ProofBuildMeta {
  builtAt: string
  proofBridge: boolean
}

export interface BuiltProofServer {
  readonly url: string
  readonly distDir: string
  readonly rebuilt: boolean
  readonly buildMs: number
  close: () => void
}

function proofDistDir(worktreeRoot: string): string {
  return join(worktreeRoot, '.etlo-dev/proof-dist')
}

function buildMetaPath(distDir: string): string {
  return join(distDir, '.etlo-proof-build.json')
}

async function hasValidProofBuild(distDir: string): Promise<boolean> {
  const indexPath = join(distDir, 'index.html')
  const metaPath = buildMetaPath(distDir)
  if (!existsSync(indexPath) || !existsSync(metaPath)) return false
  try {
    const meta = JSON.parse(await readFile(metaPath, 'utf8')) as Partial<ProofBuildMeta>
    if (!meta.proofBridge) return false
    const indexStat = await stat(indexPath)
    return indexStat.size > 0
  } catch {
    return false
  }
}

async function ensureProofBundle(
  worktreeRoot: string,
  rebuild: boolean,
): Promise<{ distDir: string; rebuilt: boolean; buildMs: number }> {
  const distDir = proofDistDir(worktreeRoot)
  if (!rebuild && (await hasValidProofBuild(distDir))) {
    return { distDir, rebuilt: false, buildMs: 0 }
  }
  await mkdir(distDir, { recursive: true })
  const desktopDir = join(worktreeRoot, 'apps/desktop')
  const startedAt = performance.now()
  const buildEnv: Record<string, string | undefined> = { ...process.env, VITE_PROOF_BRIDGE: '1' }
  delete buildEnv.VITE_ENGINE_URL
  delete buildEnv.VITE_ENGINE_TOKEN
  const proc = Bun.spawn([process.execPath, 'x', 'vite', 'build', '--outDir', distDir, '--emptyOutDir'], {
    cwd: desktopDir,
    env: buildEnv,
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  if (exitCode !== 0) {
    throw new Error(
      `Failed to build proof bundle in ${desktopDir} (exit ${exitCode}):\n${(stderr || stdout).slice(-2_000)}`,
    )
  }
  const meta: ProofBuildMeta = { builtAt: new Date().toISOString(), proofBridge: true }
  await writeFile(buildMetaPath(distDir), JSON.stringify(meta, null, 2))
  return { distDir, rebuilt: true, buildMs: Math.round(performance.now() - startedAt) }
}

function proxyRequest(request: Request, engineUrl: string, authMode: boolean): Promise<Response> {
  const url = new URL(request.url)
  const target = `${engineUrl.replace(/\/$/, '')}${url.pathname}${url.search}`
  const headers = new Headers(request.headers)
  headers.delete('host')
  if (!authMode && !headers.has('authorization')) {
    headers.set('authorization', `Bearer ${DEV_TOKEN}`)
  }
  const hasBody = request.method !== 'GET' && request.method !== 'HEAD'
  return fetch(target, {
    method: request.method,
    headers,
    body: hasBody ? request.body : undefined,
    redirect: 'manual',
  })
}

export async function startBuiltProofServer(options: {
  worktreeRoot: string
  engineUrl: string
  authMode: boolean
  rebuild: boolean
}): Promise<BuiltProofServer> {
  const { distDir, rebuilt, buildMs } = await ensureProofBundle(options.worktreeRoot, options.rebuild)
  const resolvedDist = resolve(distDir)
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      const url = new URL(request.url)
      if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/auth/')) {
        return proxyRequest(request, options.engineUrl, options.authMode)
      }
      const rel = url.pathname === '/' ? 'index.html' : url.pathname.replace(/^\/+/, '')
      const candidate = resolve(resolvedDist, rel)
      if (candidate.startsWith(resolvedDist)) {
        const file = Bun.file(candidate)
        if (await file.exists()) return new Response(file)
      }
      return new Response(Bun.file(join(resolvedDist, 'index.html')))
    },
  })
  return {
    url: `http://127.0.0.1:${server.port}`,
    distDir: resolvedDist,
    rebuilt,
    buildMs,
    close: () => {
      void server.stop(true)
    },
  }
}
