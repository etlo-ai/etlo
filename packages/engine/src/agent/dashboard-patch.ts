import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import type { DraftEdit } from '../dashboards/draft-edits.ts'
import type { Engine } from '../engine.ts'
import type { BlockDef, DashboardDef } from '../shared/types.ts'
import { normalizeBlocks, type BlockInput } from '../workspace/dashboard-file.ts'
import { blockChanges, blockShape, dashboardShape, filterShape } from '../workspace/dashboard-shape.ts'
import { saveDashboardWithFeedback } from './project-tool-feedback.ts'

const looseFilterInput = z.object({ id: z.string() }).catchall(z.unknown())

const looseBlockInput = z.object({ id: z.string(), type: z.string() }).catchall(z.unknown())

const looseBlockChanges = z.object({}).catchall(z.unknown())

export const patchDashboardInputSchema = z.object({
  id: z.string().describe('Existing dashboard id'),
  set: z
    .object({
      title: z.string().optional(),
      description: z.string().optional(),
      currency: z.string().optional(),
      syncColors: z.boolean().optional(),
      seriesColors: z.object({}).catchall(z.string()).nullable().optional(),
    })
    .optional(),
  setFilters: z.array(z.object({ filter: looseFilterInput, before: z.string().optional() })).optional(),
  removeFilters: z.array(z.string()).optional(),
  addBlocks: z.array(z.object({ block: looseBlockInput, before: z.string().optional() })).optional(),
  updateBlocks: z.array(z.object({ id: z.string(), set: looseBlockChanges })).optional(),
  moveBlocks: z.array(z.object({ id: z.string(), before: z.string().optional() })).optional(),
  removeBlocks: z.array(z.string()).optional(),
})

export type PatchDashboardInput = z.infer<typeof patchDashboardInputSchema>

interface TurnChangeOptions {
  changes: Engine['turnChanges']
}

function formatZodIssues(prefix: string, error: z.ZodError): Error {
  const issues = error.issues.map((issue) =>
    issue.path.length > 0 ? `${issue.path.join('.')}: ${issue.message}` : issue.message,
  )
  return new Error(`${prefix}: ${issues.join('; ')}`)
}

function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown, prefix: string): T {
  const parsed = schema.safeParse(value)
  if (parsed.success) return parsed.data
  throw formatZodIssues(prefix, parsed.error)
}

function toNormalizedBlock(block: BlockInput): BlockDef {
  const [normalized] = normalizeBlocks({ id: 'patch', title: 'patch', blocks: [block] }).blocks
  if (!normalized) throw new Error('Expected a block definition')
  return normalized
}

function settingsOps(set: PatchDashboardInput['set']): DraftEdit[] {
  if (!set || Object.values(set).every((value) => value === undefined)) return []
  return [{ kind: 'settings', ...set }]
}

function filterAddOps(setFilters: PatchDashboardInput['setFilters']): DraftEdit[] {
  return (setFilters ?? []).map(({ filter, before }) => ({
    kind: 'filter',
    filter: parseOrThrow(filterShape, filter, `Invalid filter "${filter.id}"`),
    before,
  }))
}

function blockOps(input: PatchDashboardInput): DraftEdit[] {
  return [
    ...(input.removeBlocks ?? []).map((id): DraftEdit => ({ kind: 'remove', id })),
    ...(input.updateBlocks ?? []).map(({ id, set }): DraftEdit => ({
      kind: 'update',
      id,
      set: parseOrThrow(blockChanges, set, `Invalid update for block "${id}"`),
    })),
    ...(input.addBlocks ?? []).map(({ block, before }): DraftEdit => ({
      kind: 'add',
      block: toNormalizedBlock(parseOrThrow(blockShape, block, `Invalid block "${block.id}"`)),
      before,
    })),
    ...(input.moveBlocks ?? []).map(({ id, before }): DraftEdit => ({ kind: 'move', id, before })),
  ]
}

function filterRemoveOps(removeFilters: PatchDashboardInput['removeFilters']): DraftEdit[] {
  return (removeFilters ?? []).map((id): DraftEdit => ({ kind: 'removeFilter', id }))
}

function collectEdits(input: PatchDashboardInput): DraftEdit[] {
  return [
    ...settingsOps(input.set),
    ...filterAddOps(input.setFilters),
    ...blockOps(input),
    ...filterRemoveOps(input.removeFilters),
  ]
}

function validatePatched(patched: DashboardDef): DashboardDef {
  return normalizeBlocks(parseOrThrow(dashboardShape, patched, 'Invalid patched dashboard'))
}

export async function patchDashboardWithFeedback(
  engine: Engine,
  principal: Principal,
  inTurn: TurnChangeOptions,
  input: PatchDashboardInput,
) {
  const edits = collectEdits(input)
  if (edits.length === 0) {
    throw new Error(
      'Send at least one change (set, setFilters, removeFilters, addBlocks, updateBlocks, moveBlocks, or removeBlocks).',
    )
  }
  const patched = validatePatched(await engine.applyDashboardEdits(principal, input.id, edits))
  return saveDashboardWithFeedback(engine, principal, inTurn, patched)
}
