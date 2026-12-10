import type { Node, Program } from 'estree'
import { HELD_AT_SCHEMA, heldEntry } from './held.ts'
import type { Rule } from './index.ts'

interface MaxComplexityOptions {
  max?: number
}

const DEFAULT_MAX_COMPLEXITY = 10

const LOGICAL_ASSIGNMENTS = new Set(['&&=', '||=', '??='])

type Parented = Node & { parent?: Parented; id?: Node | null; key?: Node }

function nameOf(node: Parented) {
  const named = [node.id, node.parent?.type === 'VariableDeclarator' ? node.parent.id : node.parent?.key]
  const name = named.find((part) => part?.type === 'Identifier' || part?.type === 'PrivateIdentifier')
  return name && 'name' in name ? `\`${name.name}\`` : 'This function'
}

interface Counted {
  node: Parented
  complexity: number
}

export const maxComplexity: Rule = {
  meta: {
    schema: [
      {
        type: 'object',
        properties: { max: { type: 'integer' }, heldAt: HELD_AT_SCHEMA },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const [options = {}] = context.options as [MaxComplexityOptions?]
    const max = options.max ?? DEFAULT_MAX_COMPLEXITY
    const open: Counted[] = []
    const over: Counted[] = []
    const enter = (node: Parented) => void open.push({ node, complexity: 1 })
    const exit = () => {
      const counted = open.pop()
      if (counted && counted.complexity > max) over.push(counted)
    }
    const branch = () => {
      const counted = open.at(-1)
      if (counted) counted.complexity++
    }
    return {
      FunctionDeclaration: enter,
      'FunctionDeclaration:exit': exit,
      FunctionExpression: enter,
      'FunctionExpression:exit': exit,
      ArrowFunctionExpression: enter,
      'ArrowFunctionExpression:exit': exit,
      IfStatement: branch,
      ConditionalExpression: branch,
      LogicalExpression: branch,
      ForStatement: branch,
      ForInStatement: branch,
      ForOfStatement: branch,
      WhileStatement: branch,
      DoWhileStatement: branch,
      CatchClause: branch,
      SwitchStatement: branch,
      AssignmentPattern: branch,
      AssignmentExpression(node: { operator: string }) {
        if (LOGICAL_ASSIGNMENTS.has(node.operator)) branch()
      },
      MemberExpression(node: { optional: boolean }) {
        if (node.optional) branch()
      },
      CallExpression(node: { optional: boolean }) {
        if (node.optional) branch()
      },
      'Program:exit'(program: Program) {
        const held = heldEntry(context)
        if (held !== undefined && over.length === held) return
        if (held !== undefined && over.length < held) {
          const change = over.length > 0 ? `lower its entry to ${over.length}` : 'remove its entry'
          context.report({
            node: program,
            message:
              `This file has ${over.length} functions over a complexity of ${max}, and \`etlo/max-complexity\` in ` +
              `.oxlintrc.json holds it at ${held}. An entry only shrinks: ${change}.`,
          })
          return
        }
        const bound =
          held === undefined ? '' : ` This file is held at ${held} such functions and has ${over.length}.`
        for (const { node, complexity } of over) {
          context.report({
            node,
            message:
              `${nameOf(node)} has a complexity of ${complexity}, over ${max}: each branch, loop, \`catch\`, ` +
              '`&&`, `||`, `??`, `?.` and default counts one, and a whole `switch` one. ' +
              `Give a branch's work a function named for it, or answer early with a guard.${bound}`,
          })
        }
      },
    }
  },
}
