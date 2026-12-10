import type { Node, Program } from 'estree'
import { relative } from 'node:path'
import type { RuleContext } from './index.ts'

interface HeldOptions {
  heldAt?: Record<string, number>
}

export const HELD_AT_SCHEMA = { type: 'object', additionalProperties: { type: 'integer' } }

export function heldEntry(context: RuleContext) {
  const [options] = context.options as [HeldOptions?]
  const map = options?.heldAt
  if (!map) return undefined
  const rel = relative(context.cwd, context.filename).replaceAll('\\', '/')
  if (Object.hasOwn(map, rel)) return map[rel]
  const normalized = context.filename.replaceAll('\\', '/')
  for (const [path, value] of Object.entries(map)) {
    if (normalized.endsWith(`/${path}`)) return value
  }
  return undefined
}

export const FIRST_LINE = { start: { line: 1, column: 0 }, end: { line: 1, column: 0 } }

const timesSaid = (count: number) => (count === 1 ? 'once' : `${count} times`)

interface HeldNodeReport {
  ruleName: string
  subject: string
  instead: string
  nodes: readonly Node[]
  program: Program
}

export function reportHeldNodes(
  context: RuleContext,
  { ruleName, subject, instead, nodes, program }: HeldNodeReport,
) {
  const held = heldEntry(context)
  const allowed = held ?? 0
  const bound = held === undefined ? 'no entry holds it' : `it is held at ${held}`
  for (const node of nodes.slice(allowed)) {
    context.report({
      node,
      message: `This file ${subject} ${timesSaid(nodes.length)}, and ${bound}. ${instead}`,
    })
  }
  if (held !== undefined && nodes.length < held) {
    const change = nodes.length > 0 ? `lower its entry to ${nodes.length}` : 'remove its entry'
    context.report({
      node: nodes[0] ?? program,
      message:
        `This file ${subject} ${timesSaid(nodes.length)}, and ` +
        `\`etlo/${ruleName}\` in .oxlintrc.json holds it at ${held}. An entry only shrinks: ${change}.`,
    })
  }
}
