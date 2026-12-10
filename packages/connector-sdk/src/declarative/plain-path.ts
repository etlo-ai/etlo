import type { ExpressionInput, JsonataNode, RecordsInput } from './expressions.ts'

const DISQUALIFYING_STEP_KEYS = [
  'stages',
  'predicate',
  'group',
  'keepArray',
  'focus',
  'index',
  'tuple',
] as const

const hasStages = (node: JsonataNode) =>
  'stages' in node || 'predicate' in node || 'group' in node || 'tuple' in node

const isPlainNameStep = (step: JsonataNode) =>
  step.type === 'name' && DISQUALIFYING_STEP_KEYS.every((key) => !(key in step))

export function plainPathOf(node: JsonataNode): readonly string[] | undefined {
  if (node.type !== 'path' || hasStages(node) || 'keepSingletonArray' in node) return undefined
  const steps = node.steps as JsonataNode[]
  if (steps.length === 0) return undefined
  const path: string[] = []
  for (const step of steps) {
    if (!isPlainNameStep(step)) return undefined
    path.push(String(step.value))
  }
  return path
}

export function evalPlainPath(
  path: readonly string[],
  input: ExpressionInput | RecordsInput,
): { hit: true; value: unknown } | { hit: false } {
  const first = path[0]
  if (first === undefined || first === 'credentialObtained' || first === 'withheldSecrets') {
    return { hit: true, value: undefined }
  }
  let current: unknown = input
  for (const segment of path) {
    if (Array.isArray(current)) return { hit: false }
    if (current === null || typeof current !== 'object') return { hit: true, value: undefined }
    if (!Object.hasOwn(current, segment)) return { hit: true, value: undefined }
    current = (current as Record<string, unknown>)[segment]
  }
  return { hit: true, value: current }
}
