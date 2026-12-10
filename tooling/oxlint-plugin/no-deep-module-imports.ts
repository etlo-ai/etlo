import type { CallExpression, ImportDeclaration, Node } from 'estree'
import { statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import type { Rule } from './index.ts'

type ExportNamedWithSource = Node & {
  source?: { value?: unknown } | null
}

type ExportAllWithSource = Node & {
  source: { value?: unknown }
}

type ImportExpressionNode = Node & {
  source: Node
}

type StringLikeNode = {
  type: string
  value?: unknown
  expressions?: unknown[]
  quasis?: { value: { cooked?: string | null } }[]
  literal?: StringLikeNode
}

type TSImportTypeNode = Node & {
  argument?: StringLikeNode
  source?: StringLikeNode
}

function staticString(node: StringLikeNode | undefined): string | undefined {
  if (!node) return undefined
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value : undefined
  if (node.type === 'TemplateLiteral' && node.expressions?.length === 0) {
    return node.quasis?.[0]?.value.cooked ?? undefined
  }
  return undefined
}

function importTypeString(node: TSImportTypeNode) {
  const source = node.source ?? node.argument
  if (!source) return undefined
  return staticString(source.type === 'TSLiteralType' ? source.literal : source)
}

const ENTRYPOINT_BASENAMES = new Set(['', 'index', 'index.ts', 'index.js'])

const toPosix = (path: string) => path.replaceAll('\\', '/')

function isFile(path: string) {
  if (path.includes('\0')) return false
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() === true
  } catch {
    return false
  }
}

const PACKAGE_SOURCE_ROOT = /^(?:packages|apps)\/[^/]+\/src$/

function findWorkspaceRoot(start: string) {
  let cursor = start
  let lastPkgDir = start
  while (true) {
    if (isFile(join(cursor, 'package.json'))) lastPkgDir = cursor
    const parent = dirname(cursor)
    if (parent === cursor) return lastPkgDir
    cursor = parent
  }
}

function isPackageRoot(dir: string, workspaceRoot: string) {
  if (dir === workspaceRoot || isFile(join(dir, 'package.json'))) return true
  const rel = toPosix(relative(workspaceRoot, dir))
  if (rel === 'src' || PACKAGE_SOURCE_ROOT.test(rel)) return true
  return basename(dir) === 'src' && isFile(join(dirname(dir), 'package.json'))
}

function isInsideDir(path: string, dir: string) {
  const rel = toPosix(relative(dir, path))
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel))
}

function isRelativeSpecifier(specifier: string) {
  return specifier === '.' || specifier === '..' || specifier.startsWith('./') || specifier.startsWith('../')
}

function resolveTarget(specifier: string, importerFile: string, importerDir: string, cwd: string) {
  if (isRelativeSpecifier(specifier)) return resolve(importerDir, specifier)
  const relImporter = toPosix(relative(cwd, importerFile))
  if (!relImporter.startsWith('apps/desktop/')) return undefined
  if (specifier.startsWith('~/')) return resolve(cwd, 'apps/desktop/src', specifier.slice(2))
  if (specifier.startsWith('~shared/')) return resolve(cwd, 'apps/desktop/shared', specifier.slice(8))
  return undefined
}

function isEntrypointOf(targetPath: string, gatedDir: string) {
  return ENTRYPOINT_BASENAMES.has(toPosix(relative(gatedDir, targetPath)))
}

function findViolatedGatedDir(
  importerDir: string,
  targetPath: string,
  workspaceRoot: string,
  isGated: (dir: string) => boolean,
) {
  let violated: string | undefined
  let cursor = dirname(targetPath)
  while (isInsideDir(cursor, workspaceRoot)) {
    if (isGated(cursor) && !isInsideDir(importerDir, cursor) && !isEntrypointOf(targetPath, cursor)) {
      violated = cursor
    }
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return violated
}

const workspaceRootCache = new Map<string, string>()
const gatedCache = new Map<string, boolean>()

function cachedWorkspaceRoot(cwd: string) {
  const cached = workspaceRootCache.get(cwd)
  if (cached !== undefined) return cached
  const root = findWorkspaceRoot(cwd)
  workspaceRootCache.set(cwd, root)
  return root
}

function isGatedDir(dir: string, workspaceRoot: string) {
  const key = `${workspaceRoot}\0${dir}`
  const cached = gatedCache.get(key)
  if (cached !== undefined) return cached
  const gated = !isPackageRoot(dir, workspaceRoot) && isFile(join(dir, 'index.ts'))
  gatedCache.set(key, gated)
  return gated
}

export const noDeepModuleImports: Rule = {
  create(context) {
    const cwd = resolve(context.cwd)
    const workspaceRoot = cachedWorkspaceRoot(cwd)
    const importerFile = resolve(cwd, context.filename)
    const importerDir = dirname(importerFile)
    const isGated = (dir: string) => isGatedDir(dir, workspaceRoot)

    function check(node: Node, specifier: unknown) {
      if (typeof specifier !== 'string') return
      const targetPath = resolveTarget(specifier, importerFile, importerDir, workspaceRoot)
      if (!targetPath) return
      const gatedDir = findViolatedGatedDir(importerDir, targetPath, workspaceRoot, isGated)
      if (!gatedDir) return
      const entrypoint = `${toPosix(relative(workspaceRoot, gatedDir))}/index.ts`
      context.report({
        node,
        message:
          `Deep import \`${specifier}\` bypasses \`${entrypoint}\`. ` +
          `Import from \`${entrypoint}\` instead, or export what you need through that module's entrypoint.`,
      })
    }

    return {
      ImportDeclaration(node: ImportDeclaration) {
        check(node, node.source.value)
      },
      ExportNamedDeclaration(node: ExportNamedWithSource) {
        check(node, node.source?.value)
      },
      ExportAllDeclaration(node: ExportAllWithSource) {
        check(node, node.source.value)
      },
      ImportExpression(node: ImportExpressionNode) {
        check(node, staticString(node.source))
      },
      TSImportType(node: TSImportTypeNode) {
        check(node, importTypeString(node))
      },
      CallExpression(node: CallExpression) {
        if (node.callee.type !== 'Identifier' || node.callee.name !== 'require') return
        const [first] = node.arguments
        if (first && first.type !== 'SpreadElement') check(node, staticString(first))
      },
    }
  },
}
