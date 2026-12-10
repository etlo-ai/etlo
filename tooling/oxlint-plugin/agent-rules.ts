import type {
  AssignmentExpression,
  CallExpression,
  ImportDeclaration,
  MemberExpression,
  Node,
  Property,
  TemplateLiteral,
} from 'estree'
import type { Rule } from './index.ts'

const QUERY_KEY_METHODS = new Set([
  'getQueryData',
  'setQueryData',
  'setQueriesData',
  'getQueriesData',
  'getQueryState',
  'ensureQueryData',
  'removeQueries',
  'cancelQueries',
  'invalidateQueries',
  'refetchQueries',
  'resetQueries',
  'prefetchQuery',
])

const ENGINE_TEST_OPENERS = new Set(['openTestEngine', 'serveTestEngine', 'openTestAccounts'])

const CLEANUP_NAMES = new Set(['cleanup', 'onCleanup'])

function staticPropertyName(key: Node, computed: boolean) {
  if (!computed && key.type === 'Identifier') return key.name
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value
  return undefined
}

function memberMethodName(node: MemberExpression) {
  return staticPropertyName(node.property, node.computed)
}

interface WrapperNode {
  type: string
  expression?: Node
}

function unwrapExpression(node: Node | undefined): Node | undefined {
  let current = node
  while (current) {
    const candidate = current as WrapperNode
    if (
      candidate.type === 'TSAsExpression' ||
      candidate.type === 'TSSatisfiesExpression' ||
      candidate.type === 'TSNonNullExpression' ||
      candidate.type === 'ParenthesizedExpression'
    ) {
      current = candidate.expression
      continue
    }
    return current
  }
  return undefined
}

const queryKeysRegistry: Rule = {
  create(context) {
    const report = (node: Node) =>
      context.report({
        node,
        message:
          'Declare React Query keys in `apps/desktop/src/lib/query-keys.ts` and reference `queryKeys.*` here; ' +
          'prefix invalidations use the `.all` key.',
      })
    return {
      Property(node: Property) {
        if (staticPropertyName(node.key, node.computed) !== 'queryKey') return
        if (unwrapExpression(node.value)?.type === 'ArrayExpression') report(node.value)
      },
      CallExpression(node: CallExpression) {
        if (node.callee.type !== 'MemberExpression') return
        const method = memberMethodName(node.callee)
        if (!method || !QUERY_KEY_METHODS.has(method)) return
        const [first] = node.arguments
        if (first && first.type !== 'SpreadElement' && unwrapExpression(first)?.type === 'ArrayExpression') {
          report(first)
        }
      },
    }
  },
}

function isGlobalFetch(callee: CallExpression['callee']) {
  if (callee.type === 'Identifier') return callee.name === 'fetch'
  if (callee.type !== 'MemberExpression' || callee.computed) return false
  if (callee.property.type !== 'Identifier' || callee.property.name !== 'fetch') return false
  return (
    callee.object.type === 'Identifier' &&
    (callee.object.name === 'globalThis' || callee.object.name === 'window')
  )
}

const noRawFetchInUi: Rule = {
  create(context) {
    return {
      CallExpression(node: CallExpression) {
        if (!isGlobalFetch(node.callee)) return
        context.report({
          node,
          message:
            'Reach the engine through `~/lib/engine` (derived from `packages/engine/src/http/api.ts`) ' +
            'rather than calling `fetch()` directly.',
        })
      },
    }
  },
}

function isModuleMockCall(callee: CallExpression['callee']) {
  if (callee.type !== 'MemberExpression' || callee.computed) return false
  if (callee.object.type !== 'Identifier' || callee.property.type !== 'Identifier') return false
  if (callee.object.name === 'mock' && callee.property.name === 'module') return true
  return callee.object.name === 'jest' && callee.property.name === 'mock'
}

const noMockModuleInTests: Rule = {
  create(context) {
    return {
      CallExpression(node: CallExpression) {
        if (!isModuleMockCall(node.callee)) return
        context.report({
          node,
          message:
            'Tests share workers (`--no-isolate`) and run against real DuckDB (`openTestEngine`): ' +
            'inject dependencies instead of calling `mock.module` or `jest.mock`.',
        })
      },
    }
  },
}

function referencesCleanup(node: CallExpression) {
  if (node.callee.type === 'Identifier' && CLEANUP_NAMES.has(node.callee.name)) return true
  return node.arguments.some((arg) => arg.type === 'Identifier' && CLEANUP_NAMES.has(arg.name))
}

const testCleanup: Rule = {
  create(context) {
    let opener: CallExpression | undefined
    let hasCleanup = false
    return {
      CallExpression(node: CallExpression) {
        if (!opener && node.callee.type === 'Identifier' && ENGINE_TEST_OPENERS.has(node.callee.name)) {
          opener = node
        }
        if (referencesCleanup(node)) hasCleanup = true
      },
      'Program:exit'() {
        if (!opener || hasCleanup) return
        context.report({
          node: opener,
          message:
            'Engine tests that open a workspace or server must register `afterEach(cleanup)` ' +
            '(from `testing/harness.ts`) so temporary workspaces and servers do not leak.',
        })
      },
    }
  },
}

const DEBUG_TAG = /\[DEBUG-[A-Za-z0-9_-]*\]/

const noDebugTag: Rule = {
  create(context) {
    const report = (node: Node) =>
      context.report({
        node,
        message: 'Remove temporary `[DEBUG-...]` instrumentation before committing.',
      })
    return {
      Literal(node: Node & { value?: unknown }) {
        if (typeof node.value === 'string' && DEBUG_TAG.test(node.value)) report(node)
      },
      TemplateLiteral(node: TemplateLiteral) {
        if (node.quasis.some((quasi) => DEBUG_TAG.test(quasi.value.raw))) report(node)
      },
    }
  },
}

const ENGINE_CLIENT_IMPORT = /^(?:\.\/engine|~\/lib\/engine)(?:\.ts)?$/

function importsEngineClient(node: ImportDeclaration) {
  if (typeof node.source.value !== 'string' || !ENGINE_CLIENT_IMPORT.test(node.source.value)) return false
  return node.specifiers.some(
    (s) => s.type === 'ImportSpecifier' && s.imported.type === 'Identifier' && s.imported.name === 'client',
  )
}

function writesWindowOrEtlo(node: AssignmentExpression) {
  if (node.left.type !== 'MemberExpression') return false
  const prop = staticPropertyName(node.left.property, node.left.computed)
  return prop === 'window' || prop === 'etlo'
}

const engineClientTestReset: Rule = {
  create(context) {
    let usesClient = false
    let stubNode: Node | undefined
    let resetsEngine = false
    return {
      ImportDeclaration(node: ImportDeclaration) {
        if (importsEngineClient(node)) usesClient = true
      },
      AssignmentExpression(node: AssignmentExpression) {
        if (!stubNode && writesWindowOrEtlo(node)) stubNode = node
      },
      CallExpression(node: CallExpression) {
        if (node.callee.type === 'Identifier' && node.callee.name === 'reloadEngine') resetsEngine = true
      },
      'Program:exit'() {
        if (!usesClient || !stubNode || resetsEngine) return
        context.report({
          node: stubNode,
          message:
            'Desktop tests that stub `window`/`window.etlo` while calling `client` must call `reloadEngine()` ' +
            'in cleanup so the cached `getEngine()` promise does not leak under `--no-isolate`.',
        })
      },
    }
  },
}

export const AGENT_RULES = {
  'query-keys-registry': queryKeysRegistry,
  'no-raw-fetch-in-ui': noRawFetchInUi,
  'no-mock-module-in-tests': noMockModuleInTests,
  'test-cleanup': testCleanup,
  'no-debug-tag': noDebugTag,
  'engine-client-test-reset': engineClientTestReset,
}
