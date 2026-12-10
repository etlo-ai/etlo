import type { CallExpression, Program } from 'estree'
import { HELD_AT_SCHEMA, reportHeldNodes } from './held.ts'
import type { Rule } from './index.ts'
import { reactHookName } from './react-hook-name.ts'

const COMPONENT_STATE_HOOKS = new Set(['useState', 'useReducer', 'useEffect', 'useLayoutEffect'])

const COMPONENT_STATE_SUBJECT = 'calls `useState`, `useReducer`, `useEffect` or `useLayoutEffect`'

const COMPONENT_STATE_INSTEAD =
  'A component holds no state or effects: keep state in an external store (`createStore` in `~/lib/store` for small state ' +
  'and forms, or `createEffectStore`/`useEffectStore` in `~/lib/effect-store` for reducers with effects), ' +
  'use `useMount`, `useKeymap`, or callback refs for DOM/lifecycle bridges, and read directly with `useStore` or through a shared store’s read hooks.'

export const noComponentState: Rule = {
  meta: {
    schema: [{ type: 'object', properties: { heldAt: HELD_AT_SCHEMA }, additionalProperties: false }],
  },
  create(context) {
    const calls: CallExpression[] = []
    return {
      CallExpression(node: CallExpression) {
        const name = reactHookName(node.callee)
        if (name !== undefined && COMPONENT_STATE_HOOKS.has(name)) calls.push(node)
      },
      'Program:exit'(program: Program) {
        reportHeldNodes(context, {
          ruleName: 'no-component-state',
          subject: COMPONENT_STATE_SUBJECT,
          instead: COMPONENT_STATE_INSTEAD,
          nodes: calls,
          program,
        })
      },
    }
  },
}
