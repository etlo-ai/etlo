import type { CallExpression } from 'estree'

export function reactHookName(callee: CallExpression['callee']) {
  if (callee.type === 'Identifier') return callee.name
  if (callee.type !== 'MemberExpression' || callee.object.type !== 'Identifier') return undefined
  if (callee.object.name !== 'React' || callee.property.type !== 'Identifier') return undefined
  return callee.property.name
}
