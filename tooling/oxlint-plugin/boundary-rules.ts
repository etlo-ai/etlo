import type { CallExpression, ImportDeclaration, Node } from 'estree'
import type { Rule } from './index.ts'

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

interface BoundaryRuleSpec {
  allowTypeOnly: boolean
  matches: (source: string) => boolean
  message: (source: string) => string
}

const NODE_BUILTINS = new Set([
  'fs',
  'path',
  'os',
  'crypto',
  'child_process',
  'net',
  'tls',
  'http',
  'https',
  'http2',
  'dgram',
  'vm',
  'worker_threads',
  'stream',
  'url',
  'zlib',
  'util',
  'events',
  'buffer',
  'process',
])

const TEST_MODULE_PATTERNS = [
  /[^/]\.(?:test|spec)(?:\.[^/]+)?$/,
  /-fixtures(?:\/|$|\.[^/]+$)/,
  /(?:^|\/)testing\//,
  /(?:^|\/)mock(?:\/|$|\.[^/]+$)/,
]

function typeOnly(node: object) {
  const { importKind, exportKind } = node as TypeScriptKinds
  return importKind === 'type' || exportKind === 'type'
}

function importsValues(node: ImportDeclaration) {
  if (typeOnly(node)) return false
  return node.specifiers.length === 0 || node.specifiers.some((specifier) => !typeOnly(specifier))
}

function exportsValues(node: ExportNamedWithSource) {
  if (typeOnly(node)) return false
  return node.specifiers.length === 0 || node.specifiers.some((specifier) => !typeOnly(specifier))
}

function staticString(node: Node | undefined) {
  if (node?.type === 'Literal' && typeof node.value === 'string') return node.value
  if (node?.type === 'TemplateLiteral' && node.expressions.length === 0) {
    return node.quasis[0]?.value.cooked ?? undefined
  }
  return undefined
}

const isEngineModule = (source: string) => source === '@etlo/engine' || source.startsWith('@etlo/engine/')

function isServerModule(source: string) {
  if (source.startsWith('node:') || source.startsWith('bun:') || source.startsWith('@duckdb/')) return true
  if (source === 'electron' || source.startsWith('electron/')) return true
  return NODE_BUILTINS.has(source.split('/')[0] ?? '')
}

const isTestModule = (source: string) => TEST_MODULE_PATTERNS.some((pattern) => pattern.test(source))

const isReactModule = (source: string) =>
  source === 'react' ||
  source.startsWith('react/') ||
  source === 'react-dom' ||
  source.startsWith('react-dom/')

const isElectronModule = (source: string) => source === 'electron' || source.startsWith('electron/')

const isRendererModule = (source: string) =>
  source.startsWith('~/') || /^\.\.(?:\/\.\.)*\/src(?:\/|$)/.test(source)

const isRelativeElectronModule = (source: string) => /^\.\.(?:\/\.\.)*\/electron(?:\/|$)/.test(source)

const isSharedForbiddenModule = (source: string) =>
  isServerModule(source) ||
  isEngineModule(source) ||
  isReactModule(source) ||
  isRendererModule(source) ||
  isRelativeElectronModule(source)

const isUiPrimitiveModule = (source: string) =>
  source === '@ui-sdk/react' ||
  source.startsWith('@ui-sdk/react/') ||
  source === '@ui-sdk/core' ||
  source.startsWith('@ui-sdk/core/') ||
  source === '@base-ui/react' ||
  source.startsWith('@base-ui/react/')

export function moduleSourceVisitors(
  allowTypeOnly: boolean,
  check: (node: Node, source: unknown) => void,
  onCall?: (node: CallExpression) => void,
) {
  return {
    ImportDeclaration(node: ImportDeclaration) {
      if (!allowTypeOnly || importsValues(node)) check(node, node.source.value)
    },
    ExportNamedDeclaration(node: ExportNamedWithSource) {
      if (!allowTypeOnly || exportsValues(node)) check(node, node.source?.value)
    },
    ExportAllDeclaration(node: ExportAllWithSource) {
      if (!allowTypeOnly || !typeOnly(node)) check(node, node.source.value)
    },
    ImportExpression(node: ImportExpressionNode) {
      check(node, staticString(node.source))
    },
    CallExpression(node: CallExpression) {
      if (node.callee.type === 'Identifier' && node.callee.name === 'require') {
        const [first] = node.arguments
        if (first && first.type !== 'SpreadElement') check(node, staticString(first))
        return
      }
      onCall?.(node)
    },
  }
}

function boundaryRule(spec: BoundaryRuleSpec): Rule {
  return {
    create(context) {
      return moduleSourceVisitors(spec.allowTypeOnly, (node, source) => {
        if (typeof source === 'string' && spec.matches(source)) {
          context.report({ node, message: spec.message(source) })
        }
      })
    },
  }
}

const desktopEngineTypesOnly = boundaryRule({
  allowTypeOnly: true,
  matches: isEngineModule,
  message: (source) =>
    `Browser code imports only types from \`${source}\`, not runtime values. ` +
    'Use `import type` or `export type` for shared contracts, and reach the engine over HTTP through `~/lib/engine`.',
})

const noServerImportsInBrowser = boundaryRule({
  allowTypeOnly: true,
  matches: isServerModule,
  message: (source) =>
    `Browser code does not import server module \`${source}\` at runtime. ` +
    'Move Node, Electron, or DuckDB work into the engine or `apps/desktop/electron/`, and reach it over HTTP or the preload bridge.',
})

const noTestImportsInProd = boundaryRule({
  allowTypeOnly: false,
  matches: isTestModule,
  message: (source) =>
    `Production code does not import test or fixture module \`${source}\`. ` +
    'Move shared helpers into a production module instead of importing from tests, fixtures, testing harnesses, or mocks.',
})

const noReactInStores = boundaryRule({
  allowTypeOnly: false,
  matches: isReactModule,
  message: (source) =>
    `Stores and reducers are plain TypeScript modules and do not import \`${source}\`. ` +
    'Wire stores to React via `useStore` or `useEffectStore` from `~/lib/effect-store`.',
})

const noElectronInPackages = boundaryRule({
  allowTypeOnly: false,
  matches: isElectronModule,
  message: (source) =>
    `Shared packages do not import \`${source}\`. Keep Electron integration in \`apps/desktop/electron/\`.`,
})

const noUiSdkOutsidePrimitives = boundaryRule({
  allowTypeOnly: false,
  matches: isUiPrimitiveModule,
  message: (source) =>
    `Compose primitives from \`~/components/ui/*\` instead of importing \`${source}\` directly; ` +
    'extend `components/ui/` and log the change in `components/ui/README.md` if needed.',
})

const noRendererImportsInElectron = boundaryRule({
  allowTypeOnly: true,
  matches: (source) => isRendererModule(source) || isReactModule(source),
  message: (source) =>
    `Electron code does not import renderer module \`${source}\` at runtime. ` +
    'Move runtime-agnostic desktop logic into `apps/desktop/shared/` and keep cross-process imports type-only.',
})

const desktopElectronTypesOnly = boundaryRule({
  allowTypeOnly: true,
  matches: isRelativeElectronModule,
  message: (source) =>
    `Browser code imports only types from \`${source}\`, not runtime values. ` +
    'Move shared constants or pure helpers into `apps/desktop/shared/`, and reach Electron over the preload bridge.',
})

const noRuntimeImportsInShared = boundaryRule({
  allowTypeOnly: false,
  matches: isSharedForbiddenModule,
  message: (source) =>
    `\`apps/desktop/shared/\` stays runtime-agnostic and does not import \`${source}\`. ` +
    'Keep Node, Electron, React, and DOM code on its own side of the seam.',
})

export const BOUNDARY_RULES = {
  'desktop-engine-types-only': desktopEngineTypesOnly,
  'desktop-electron-types-only': desktopElectronTypesOnly,
  'no-server-imports-in-browser': noServerImportsInBrowser,
  'no-renderer-imports-in-electron': noRendererImportsInElectron,
  'no-runtime-imports-in-shared': noRuntimeImportsInShared,
  'no-test-imports-in-prod': noTestImportsInProd,
  'no-react-in-stores': noReactInStores,
  'no-electron-in-packages': noElectronInPackages,
  'no-ui-sdk-outside-primitives': noUiSdkOutsidePrimitives,
}
