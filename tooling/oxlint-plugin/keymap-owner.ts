import type { AssignmentExpression, CallExpression, MemberExpression, Node } from 'estree'
import type { Rule } from './index.ts'

const KEY_EVENTS = new Set(['keydown', 'keypress', 'keyup'])
const KEY_HANDLERS = new Set(['onkeydown', 'onkeypress', 'onkeyup'])
const PAGES = new Set(['document', 'globalThis', 'self', 'window'])

function memberName(node: MemberExpression) {
  if (!node.computed && node.property.type === 'Identifier') return node.property.name
  if (node.computed && node.property.type === 'Literal' && typeof node.property.value === 'string') {
    return node.property.value
  }
  return undefined
}

function isPage(node: Node): boolean {
  if (node.type === 'Identifier') return PAGES.has(node.name)
  if (node.type !== 'MemberExpression') return false
  const name = memberName(node)
  return name !== undefined && PAGES.has(name) && isPage(node.object)
}

function isPageMember(node: Node, matches: (name: string) => boolean): boolean {
  if (node.type !== 'MemberExpression') return false
  const name = memberName(node)
  return name !== undefined && matches(name) && isPage(node.object)
}

function isKeyListener(node: CallExpression): boolean {
  const [first] = node.arguments
  if (first?.type !== 'Literal' || typeof first.value !== 'string' || !KEY_EVENTS.has(first.value)) {
    return false
  }
  return isPageMember(node.callee, (name) => name === 'addEventListener')
}

const KEYMAP_OWNER_MESSAGE =
  'Only `~/lib/keymap` listens for keyboard events on the page. Register shortcuts through `useKeymap` instead.'

export const keymapOwner: Rule = {
  create(context) {
    return {
      AssignmentExpression(node: AssignmentExpression) {
        if (isPageMember(node.left, (name) => KEY_HANDLERS.has(name))) {
          context.report({ node, message: KEYMAP_OWNER_MESSAGE })
        }
      },
      CallExpression(node: CallExpression) {
        if (isKeyListener(node)) {
          context.report({ node, message: KEYMAP_OWNER_MESSAGE })
        }
      },
    }
  },
}
