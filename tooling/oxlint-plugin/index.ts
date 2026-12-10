import type {
  AssignmentExpression,
  CallExpression,
  Comment,
  ConditionalExpression,
  Identifier,
  ImportDeclaration,
  NewExpression,
  Node,
  ObjectExpression,
  Program,
  Property,
  Statement,
  VariableDeclarator,
} from 'estree'
import { AGENT_RULES } from './agent-rules.ts'
import { BOUNDARY_RULES, moduleSourceVisitors } from './boundary-rules.ts'
import { designValues } from './design-values.ts'
import { engineLayerBoundaries } from './engine-layers.ts'
import { etloIcons } from './etlo-icons.ts'
import { HELD_RULES } from './held-rules.ts'
import { keymapOwner } from './keymap-owner.ts'
import { NO_COMMENTS_MESSAGE, noComments } from './no-comments.ts'
import { noDeepModuleImports } from './no-deep-module-imports.ts'
import { reactHookName } from './react-hook-name.ts'
import { typeScale } from './type-scale.ts'
import { uiComponents } from './ui-components.ts'

export { NO_COMMENTS_MESSAGE }

export type SourceComment = Omit<Comment, 'type' | 'range' | 'loc'> & {
  type: Comment['type'] | 'Shebang'
  range: [number, number]
  loc: NonNullable<Comment['loc']>
}

export interface RuleContext {
  filename: string
  cwd: string
  options: readonly unknown[]
  sourceCode: { text: string; getAllComments(): SourceComment[]; scopeManager: ScopeManager }
  report(diagnostic: { message: string; node?: Node; loc?: Comment['loc'] }): void
}

interface Variable {
  name: string
  defs: { type: string; node: Node }[]
  scope: Scope
  references: Reference[]
}

interface Reference {
  identifier: Identifier & { parent: Node }
  from: Scope
  // oxlint: null for a name that neither the file nor the config's globals declare.
  resolved: Variable | null
}

interface Scope {
  // oxlint: the references made in the scope or the scopes inside it to names declared outside it.
  through: Reference[]
  // oxlint: the scope of the function it is in, or of the module; itself when it is one.
  variableScope: Scope
}

interface ScopeManager {
  acquire(node: Node): Scope | null
  getDeclaredVariables(node: Node): Variable[]
}

type Visitors = { [selector: string]: ((node: never) => void) | undefined }

export interface Rule {
  // oxlint: a rule refuses the options its config gives it unless it has a schema, one entry per option.
  meta?: { schema: object[] }
  create(context: RuleContext): Visitors
}

const requireSuppressionReason: Rule = {
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const text = comment.value.trim()
          if (!/^(oxlint|eslint)-disable/.test(text)) continue
          if (/ --\s+\S/.test(text)) continue
          context.report({
            loc: comment.loc,
            message: 'A disabled rule says why: `// oxlint-disable-next-line <rule> -- <the reason>`.',
          })
        }
      },
    }
  },
}

const noNestedTernaryBranch: Rule = {
  create(context) {
    return {
      ConditionalExpression(node: ConditionalExpression) {
        for (const branch of [node.test, node.consequent]) {
          if (branch.type !== 'ConditionalExpression') continue
          context.report({
            node: branch,
            message:
              'A ternary inside another’s condition or then-branch: make it an `if`, or name the inner value. ' +
              'A chain in the else-branch (`a ? x : b ? y : z`) is fine.',
          })
        }
      },
    }
  },
}

const isBunSleep = (callee: CallExpression['callee']) =>
  callee.type === 'MemberExpression' &&
  callee.object.type === 'Identifier' &&
  callee.object.name === 'Bun' &&
  callee.property.type === 'Identifier' &&
  callee.property.name === 'sleep'

const isPromiseConstructor = (node: NewExpression) =>
  node.callee.type === 'Identifier' && node.callee.name === 'Promise'

function timerPromiseNames(node: ImportDeclaration) {
  if (node.source.value !== 'node:timers/promises' && node.source.value !== 'timers/promises') return []
  return node.specifiers
    .filter((specifier) => specifier.type === 'ImportSpecifier')
    .filter(
      (specifier) => specifier.imported.type === 'Identifier' && specifier.imported.name === 'setTimeout',
    )
    .map((specifier) => specifier.local.name)
}

const noSleepInTests: Rule = {
  create(context) {
    if (!/\.test\.tsx?$/.test(context.filename)) return {}
    let promiseDepth = 0
    const timerPromises = new Set<string>()
    const report = (node: Node) =>
      context.report({
        node,
        message:
          'A test waits for an event or a state, not for time to pass: await what you expect, or `until(read, done)` ' +
          'from testing/harness.ts. A fake’s latency or a quiet period keeps its sleep behind a disable that says why.',
      })
    return {
      ImportDeclaration(node: ImportDeclaration) {
        for (const name of timerPromiseNames(node)) timerPromises.add(name)
      },
      NewExpression(node: NewExpression) {
        if (isPromiseConstructor(node)) promiseDepth++
      },
      'NewExpression:exit'(node: NewExpression) {
        if (isPromiseConstructor(node)) promiseDepth--
      },
      CallExpression(node: CallExpression) {
        const { callee } = node
        if (isBunSleep(callee)) report(node)
        else if (callee.type !== 'Identifier') return
        else if (timerPromises.has(callee.name)) report(node)
        else if (promiseDepth > 0 && callee.name === 'setTimeout') report(node)
      },
    }
  },
}

const noManualMemo: Rule = {
  create(context) {
    return {
      CallExpression(node: CallExpression) {
        const name = reactHookName(node.callee)
        if (name !== 'useMemo' && name !== 'useCallback') return
        context.report({
          node,
          message: `The React Compiler memoizes this itself: write the ${name === 'useMemo' ? 'value' : 'function'} plainly, without ${name}.`,
        })
      },
    }
  },
}

function moduleDeclarators(statement: Statement | Program['body'][number]): VariableDeclarator[] {
  if (statement.type === 'VariableDeclaration') return statement.declarations
  if (statement.type !== 'ExportNamedDeclaration') return []
  if (statement.declaration?.type !== 'VariableDeclaration') return []
  return statement.declaration.declarations
}

const functionDeclarations: Rule = {
  create(context) {
    return {
      Program(node: Program) {
        for (const declarator of node.body.flatMap(moduleDeclarators)) {
          const { init } = declarator
          if (init?.type !== 'ArrowFunctionExpression' && init?.type !== 'FunctionExpression') continue
          if (init.body.type !== 'BlockStatement') continue
          context.report({
            node: declarator,
            message:
              'A function with a body is a `function` declaration: `function name(…) { … }`. ' +
              'A `const` arrow is for a single expression.',
          })
        }
      },
    }
  },
}

const noEnum: Rule = {
  create(context) {
    return {
      TSEnumDeclaration(node: Node) {
        context.report({
          node,
          message:
            "A literal union instead of an enum: `type Mode = 'a' | 'b'`, with `const MODES = ['a', 'b'] as const` " +
            'when the values are needed at runtime.',
        })
      },
    }
  },
}

const isBunServe = (callee: CallExpression['callee']) =>
  callee.type === 'MemberExpression' &&
  callee.object.type === 'Identifier' &&
  callee.object.name === 'Bun' &&
  callee.property.type === 'Identifier' &&
  callee.property.name === 'serve'

const isNamed = (key: Node, name: string) =>
  (key.type === 'Identifier' && key.name === name) || (key.type === 'Literal' && key.value === name)

const hasKey = (options: ObjectExpression, name: string) =>
  options.properties.some((property) => property.type === 'Property' && isNamed(property.key, name))

const namesListenAddress = (options: ObjectExpression) =>
  hasKey(options, 'hostname') || hasKey(options, 'unix')

const serverNamesHostname: Rule = {
  create(context) {
    return {
      CallExpression(node: CallExpression) {
        if (!isBunServe(node.callee)) return
        const [options] = node.arguments
        if (options?.type !== 'ObjectExpression' || namesListenAddress(options)) return
        context.report({
          node,
          message:
            "A server names the address it listens on: `hostname: '127.0.0.1'` for a test's or a local one, " +
            'or `unix` for a socket path. ' +
            'Without it Bun.serve listens on every interface, and another process can take its port on 127.0.0.1.',
        })
      },
    }
  },
}

const SOCKET_MODULES = new Set(['net', 'tls', 'dgram', 'http', 'https', 'http2'])

const BUN_SOCKETS = new Set(['connect', 'listen', 'udpSocket'])

const opensSockets = (source: unknown) =>
  typeof source === 'string' && SOCKET_MODULES.has(source.replace(/^node:/, ''))

const isBunSocket = (callee: CallExpression['callee']) =>
  callee.type === 'MemberExpression' &&
  callee.object.type === 'Identifier' &&
  callee.object.name === 'Bun' &&
  callee.property.type === 'Identifier' &&
  BUN_SOCKETS.has(callee.property.name)

const connectorDials: Rule = {
  create(context) {
    if (/\.test\.tsx?$/.test(context.filename)) return {}
    const report = (node: Node, what: string) =>
      context.report({
        node,
        message:
          `A connector reaches a host through its context, not ${what}: \`ctx.dial({ host, port })\` for a host ` +
          'and port, `ctx.fetch` for HTTP. They connect only where the user confirmed, by the rules of ' +
          'docs/security.md; a socket the connector opens itself is checked by nothing (ADR 0022).',
      })
    return moduleSourceVisitors(
      true,
      (node, source) => {
        if (opensSockets(source)) report(node, String(source))
      },
      (node) => {
        if (isBunSocket(node.callee)) report(node, 'Bun’s own sockets')
      },
    )
  },
}

const READS = new Set(['Identifier', 'MemberExpression', 'ChainExpression'])

function passesOn(node: Node | undefined): boolean {
  const value = unwrapped(node)
  if (value === undefined || READS.has(value.type)) return true
  if (value.type === 'Literal') return value.value === false || value.value === null
  if (value.type === 'LogicalExpression') return passesOn(value.left) && passesOn(value.right)
  if (value.type === 'AssignmentPattern') return passesOn(value.right)
  if (value.type === 'ObjectPattern' || value.type === 'ArrayPattern') return true
  return false
}

interface SetOnlyInTestsOptions {
  names?: Record<string, string>
}

function keyName(key: Node) {
  if (key.type === 'Identifier') return key.name
  if (key.type === 'Literal' && typeof key.value === 'string') return key.value
  return undefined
}

const writtenOut = (computed: boolean, key: Node) => !computed || key.type === 'Literal'

const setOnlyInTests: Rule = {
  meta: {
    schema: [
      {
        type: 'object',
        properties: { names: { type: 'object', additionalProperties: { type: 'string' } } },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const [options] = context.options as [SetOnlyInTestsOptions?]
    const names = new Map(Object.entries(options?.names ?? {}))
    const check = (key: Node, value: Node, node: Node) => {
      const name = keyName(key)
      const why = name === undefined ? undefined : names.get(name)
      if (why === undefined || passesOn(value)) return
      context.report({
        node,
        message:
          `Only a test sets \`${name}\`: ${why}. Pass on the caller's value, or leave it unset; ` +
          '`etlo/set-only-in-tests` in .oxlintrc.json lists the files that may set it.',
      })
    }
    return {
      Property(node: Property) {
        if (writtenOut(node.computed, node.key)) check(node.key, node.value, node)
      },
      AssignmentExpression(node: AssignmentExpression) {
        const { left } = node
        if (left.type === 'MemberExpression' && writtenOut(left.computed, left.property)) {
          check(left.property, node.right, node)
        }
      },
    }
  },
}

function declaredSetter(node: VariableDeclarator) {
  if (node.init?.type !== 'CallExpression' || reactHookName(node.init.callee) !== 'useState') return undefined
  if (node.id.type !== 'ArrayPattern') return undefined
  const setter = node.id.elements[1]
  return setter?.type === 'Identifier' ? setter.name : undefined
}

function isEffect(node: CallExpression) {
  const name = reactHookName(node.callee)
  return name === 'useEffect' || name === 'useLayoutEffect'
}

const isFunction = (node: Node | undefined) =>
  node?.type === 'ArrowFunctionExpression' ||
  node?.type === 'FunctionExpression' ||
  node?.type === 'FunctionDeclaration'

const isSetter = (variable: Variable) =>
  variable.defs.some(
    ({ node }) => node.type === 'VariableDeclarator' && declaredSetter(node) === variable.name,
  )

const TYPE_WRAPPERS = new Set(['TSSatisfiesExpression', 'TSAsExpression', 'TSNonNullExpression'])

function unwrapped(node: Node | undefined): Node | undefined {
  const wrapper = node as { type: string; expression?: Node } | undefined
  return wrapper && TYPE_WRAPPERS.has(wrapper.type) ? unwrapped(wrapper.expression) : node
}

function functionsHeld(variable: Variable) {
  return variable.defs.flatMap((def) => {
    if (def.type === 'FunctionName') return [def.node]
    if (def.type !== 'Variable' || def.node.type !== 'VariableDeclarator') return []
    const init = unwrapped(def.node.init ?? undefined)
    const isEffectEvent = init?.type === 'CallExpression' && reactHookName(init.callee) === 'useEffectEvent'
    const held = isEffectEvent ? unwrapped(init.arguments[0]) : init
    return held && isFunction(held) ? [held] : []
  })
}

function setterReached(
  fn: Node,
  scopes: ScopeManager,
  seen = new Set<Variable>(),
): { setter: string; through?: string } | undefined {
  const outside = (scopes.acquire(fn)?.through ?? [])
    // ESTree: its types have no TypeScript nodes.
    .filter((reference) => (reference.identifier.parent.type as string) !== 'TSTypeQuery')
    .flatMap((reference) => reference.resolved ?? [])
  const setter = outside.find(isSetter)
  if (setter) return { setter: setter.name }
  for (const variable of outside) {
    if (seen.has(variable)) continue
    seen.add(variable)
    for (const held of functionsHeld(variable)) {
      const reached = setterReached(held, scopes, seen)
      if (reached) return { setter: reached.setter, through: variable.name }
    }
  }
  return undefined
}

const noSetterInEffect: Rule = {
  create(context) {
    return {
      CallExpression(node: CallExpression) {
        const [callback] = node.arguments
        if (!isEffect(node) || !isFunction(callback)) return
        const reached = setterReached(callback, context.sourceCode.scopeManager)
        if (!reached) return
        const how = reached.through
          ? `reaches the \`useState\` setter \`${reached.setter}\` through \`${reached.through}\``
          : `names the \`useState\` setter \`${reached.setter}\``
        context.report({
          node: node.callee,
          message:
            `An effect sets no state, and this one ${how}. ` +
            'Dispatch what the effect hears as an event and let the reducer decide, ' +
            'or keep what it subscribes to in a store read with `useSyncExternalStore`.',
        })
      },
    }
  },
}

const noSetterInRender: Rule = {
  create(context) {
    const read = new Set<Variable>()
    return {
      VariableDeclarator(node: VariableDeclarator) {
        const name = declaredSetter(node)
        if (name === undefined) return
        const declared = context.sourceCode.scopeManager.getDeclaredVariables(node)
        const setter = declared.find((variable) => variable.name === name)
        if (!setter || read.has(setter)) return
        read.add(setter)
        for (const { identifier, from } of setter.references) {
          const call = identifier.parent
          const isCalled = call.type === 'CallExpression' && call.callee === identifier
          if (!isCalled || from.variableScope !== setter.scope.variableScope) continue
          context.report({
            node: call,
            message:
              `State is not set while rendering, and \`${setter.name}\` is called in the body that declares it. ` +
              'Work the value out from the props and state as it renders, ' +
              'or dispatch what happened as an event and let the reducer decide.',
          })
        }
      },
    }
  },
}

export default {
  meta: { name: 'etlo' },
  rules: {
    'require-suppression-reason': requireSuppressionReason,
    'no-nested-ternary-branch': noNestedTernaryBranch,
    'no-sleep-in-tests': noSleepInTests,
    'no-manual-memo': noManualMemo,
    'function-declarations': functionDeclarations,
    'no-enum': noEnum,
    'server-names-hostname': serverNamesHostname,
    'connector-dials': connectorDials,
    'set-only-in-tests': setOnlyInTests,
    'no-setter-in-effect': noSetterInEffect,
    'no-setter-in-render': noSetterInRender,
    'no-comments': noComments,
    'no-deep-module-imports': noDeepModuleImports,
    'keymap-owner': keymapOwner,
    'type-scale': typeScale,
    'design-values': designValues,
    'engine-layer-boundaries': engineLayerBoundaries,
    'etlo-icons': etloIcons,
    'ui-components': uiComponents,
    ...AGENT_RULES,
    ...BOUNDARY_RULES,
    ...HELD_RULES,
  },
}
