import type { ImportDeclaration, Node } from 'estree'
import { dirname, relative, resolve } from 'node:path'
import type { Rule, RuleContext } from './index.ts'

const ENGINE_SRC_MARKER = '/packages/engine/src/'
const SHARED = 'shared'
const TOP = new Set(['http', 'startup', 'testing'])
const CONNECTOR_SIDE = new Set(['shared/net.ts'])

export const ENGINE_LAYER_ALLOWED: Record<string, readonly string[]> = {
  auth: [],
  db: [],
  workspace: ['auth', 'db'],
  'connector-process': ['connector-side'],
  browser: ['auth', 'connector-side'],
  connectors: ['browser', 'connector-process', 'connector-side', 'workspace'],
  community: ['connectors', 'workspace'],
  sync: ['connector-process', 'db', 'workspace'],
  sources: ['auth', 'connector-process', 'connectors', 'sync', 'workspace'],
  models: ['db', 'workspace'],
  metrics: ['db', 'models', 'workspace'],
  dashboards: ['db', 'metrics', 'models', 'workspace'],
  lineage: ['dashboards', 'db', 'workspace'],
  query: ['db'],
  agent: ['auth', 'dashboards', 'db', 'query', 'sync', 'workspace', 'engine.ts'],
  mcp: ['auth', 'db', 'query', 'sync', 'workspace', 'engine.ts'],
}

const ALLOWED = ENGINE_LAYER_ALLOWED

const TYPES_ONLY: Record<string, readonly string[]> = {
  agent: ['dashboards'],
}

interface TypeScriptKinds {
  importKind?: string
  exportKind?: string
}

type ExportNamedWithSource = Node & {
  source?: { value?: unknown } | null
  exportKind?: string
  specifiers: object[]
}

type ExportAllWithSource = Node & {
  source: { value?: unknown }
  exportKind?: string
}

type ImportExpressionNode = Node & {
  source: Node
}

function isTypeOnlyNode(node: object) {
  const { importKind, exportKind } = node as TypeScriptKinds
  return importKind === 'type' || exportKind === 'type'
}

function isTypeOnlyImport(node: ImportDeclaration) {
  if (isTypeOnlyNode(node)) return true
  return node.specifiers.length > 0 && node.specifiers.every(isTypeOnlyNode)
}

function isTypeOnlyExport(node: ExportNamedWithSource) {
  if (isTypeOnlyNode(node)) return true
  return node.specifiers.length > 0 && node.specifiers.every(isTypeOnlyNode)
}

function areaOf(path: string) {
  return path.split('/')[0] ?? path
}

function areaBreach(fromArea: string, toArea: string, typeOnly: boolean): string | null {
  const allowed = ALLOWED[fromArea]
  if (!allowed) {
    return `${fromArea}/ is not in engine layers; add it to ALLOWED in layers.test.ts and engine-layers.ts.`
  }
  if (toArea === SHARED) return null
  if (TYPES_ONLY[fromArea]?.includes(toArea) && !typeOnly) {
    return `${fromArea}/ takes only types from ${toArea}/: use \`import type\`, and reach the rest through \`engine.ts\`.`
  }
  if (allowed.includes(toArea)) return null
  return `${fromArea}/ may import ${[...allowed, SHARED].join(', ')} (not ${toArea}/). Move cross-layer orchestration to the engine root or an allowed layer.`
}

function breachMessage(from: string, to: string, typeOnly: boolean): string | null {
  const fromArea = areaOf(from)
  const toArea = areaOf(to)
  if (fromArea === toArea || !from.includes('/') || TOP.has(fromArea)) return null
  if (fromArea === SHARED) return `${from} is shared, so it imports only the other shared files.`
  if (fromArea === 'connector-side') {
    return CONNECTOR_SIDE.has(to) ? null : 'A connector process loads no other engine module.'
  }
  return areaBreach(fromArea, toArea, typeOnly)
}

function engineSrcSplit(filename: string): { srcRoot: string; relPath: string } | undefined {
  const normalized = filename.replaceAll('\\', '/')
  const markerIndex = normalized.indexOf(ENGINE_SRC_MARKER)
  if (markerIndex === -1) return undefined
  const srcRoot = normalized.slice(0, markerIndex + ENGINE_SRC_MARKER.length - 1)
  const relPath = normalized.slice(markerIndex + ENGINE_SRC_MARKER.length)
  return { srcRoot, relPath }
}

function resolveTarget(srcRoot: string, relPath: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined
  const target = relative(srcRoot, resolve(srcRoot, dirname(relPath), specifier)).replaceAll('\\', '/')
  return target.startsWith('..') ? undefined : target
}

function checkEdge(
  context: RuleContext,
  srcRoot: string,
  relPath: string,
  node: Node,
  specifier: unknown,
  typeOnly: boolean,
) {
  if (typeof specifier !== 'string') return
  const target = resolveTarget(srcRoot, relPath, specifier)
  if (!target) return
  const message = breachMessage(relPath, target, typeOnly)
  if (message) context.report({ node, message })
}

export const engineLayerBoundaries: Rule = {
  create(context) {
    const split = engineSrcSplit(context.filename)
    if (!split || split.relPath.endsWith('.test.ts')) return {}
    if (context.sourceCode.text.includes('testing/harness.ts')) return {}
    const { srcRoot, relPath } = split
    const check = (node: Node, specifier: unknown, typeOnly: boolean) =>
      checkEdge(context, srcRoot, relPath, node, specifier, typeOnly)
    return {
      ImportDeclaration(node: ImportDeclaration) {
        check(node, node.source.value, isTypeOnlyImport(node))
      },
      ExportNamedDeclaration(node: ExportNamedWithSource) {
        check(node, node.source?.value, isTypeOnlyExport(node))
      },
      ExportAllDeclaration(node: ExportAllWithSource) {
        check(node, node.source.value, isTypeOnlyNode(node))
      },
      ImportExpression(node: ImportExpressionNode) {
        if (node.source.type === 'Literal') check(node, node.source.value, false)
      },
    }
  },
}
