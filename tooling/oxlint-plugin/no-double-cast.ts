import type { Node } from 'estree'
import type { Rule } from './index.ts'

interface ExpressionNode {
  type: string
  expression?: ExpressionNode
  typeAnnotation?: { type: string }
}

function unwrapParens(node: ExpressionNode | undefined) {
  let current = node
  while (current?.type === 'ParenthesizedExpression') current = current.expression
  return current
}

function isDoubleOrBottomCast(node: ExpressionNode) {
  if (node.typeAnnotation?.type === 'TSNeverKeyword') return true
  return unwrapParens(node.expression)?.type === 'TSAsExpression'
}

const MESSAGE =
  'Avoid double casts (`as unknown as T`) and `as never`: narrow with a guard, fix the types, ' +
  'or isolate one edge helper for an untyped third-party API.'

export const noDoubleCast: Rule = {
  create(context) {
    return {
      TSAsExpression(node: Node) {
        if (isDoubleOrBottomCast(node as ExpressionNode)) {
          context.report({ node, message: MESSAGE })
        }
      },
    }
  },
}
