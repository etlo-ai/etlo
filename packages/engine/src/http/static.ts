import { realpath, stat } from 'node:fs/promises'
import { extname, isAbsolute, relative, resolve } from 'node:path'

const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
}

const HASHED_ASSET = /^assets\/.+-[A-Za-z0-9_-]{8}\.[a-z0-9]+$/

export interface StaticSite {
  respond(pathname: string): Promise<Response>
}

export async function openStaticSite(dir: string): Promise<StaticSite> {
  const root = resolve(dir)
  const index = resolve(root, 'index.html')
  const indexStat = await stat(index).catch(() => undefined)
  if (!indexStat?.isFile()) {
    throw new Error(
      `No index.html in ${root}. Build the desktop renderer first (bun run --cwd apps/desktop build) or point --ui at a built Vite dist folder.`,
    )
  }
  const realRoot = await realpath(root)

  function fileResponse(path: string, cacheControl: string) {
    return new Response(Bun.file(path), {
      headers: { ...SECURITY_HEADERS, 'cache-control': cacheControl },
    })
  }

  async function stays(path: string) {
    const real = await realpath(path).catch(() => undefined)
    if (real === undefined) return false
    const inside = relative(realRoot, real)
    return !inside.startsWith('..') && !isAbsolute(inside)
  }

  function fileFor(pathname: string) {
    let decoded: string
    try {
      decoded = decodeURIComponent(pathname)
    } catch {
      return undefined
    }
    if (decoded.includes('\0')) return undefined
    const path = resolve(root, decoded.replace(/^\/+/, ''))
    const inside = relative(root, path)
    if (inside.startsWith('..') || isAbsolute(inside)) return undefined
    return { path, inside }
  }

  const notFound = () => new Response('Not found', { status: 404, headers: SECURITY_HEADERS })

  return {
    async respond(pathname) {
      const file = fileFor(pathname)
      if (!file) return notFound()
      if (file.inside === '') return fileResponse(index, 'no-cache')
      const found = await stat(file.path).catch(() => undefined)
      if (found?.isFile()) {
        if (!(await stays(file.path))) return notFound()
        const immutable = HASHED_ASSET.test(file.inside)
        return fileResponse(file.path, immutable ? 'public, max-age=31536000, immutable' : 'no-cache')
      }
      if (extname(file.inside) === '') return fileResponse(index, 'no-cache')
      return notFound()
    },
  }
}
