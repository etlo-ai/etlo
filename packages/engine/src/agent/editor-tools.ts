import { tool } from 'ai'
import { z } from 'zod'
import type { Principal } from '../auth/principal.ts'
import { type BlockInput, inferSqlClock, withInferredBlockClock } from '../workspace/dashboard-file.ts'
import { blockChanges, blockShape, dashboardShape, filterShape } from '../workspace/dashboard-shape.ts'
import type { DraftEdit } from '../dashboards/draft-edits.ts'
import type { Engine } from '../engine.ts'
import type { BlockDef } from '../shared/types.ts'
import { draftScopeOf, type DraftScope, type EditorContext } from './draft-scope.ts'

export { draftScopeOf, type DraftScope, type EditorContext }

function toBlockDef(block: BlockInput): BlockDef {
  if (block.type === 'text') return block
  return block.title === undefined ? { ...block, title: '' } : { ...block, title: block.title }
}

export function draftTools(engine: Engine, principal: Principal, draft: DraftScope | undefined) {
  const edit = (change: DraftEdit) => {
    const { dashboardId, turnId } = editedDraft(draft)
    return engine.editDashboardDraft(principal, dashboardId, change, { turnId, unresolvedWritten: 'refuse' })
  }
  const withBlockLint = async <T extends { applied: boolean }>(result: T, blockId: string) => {
    if (!result.applied) return result
    const { dashboardId } = editedDraft(draft)
    const lintWarnings = await engine.lintDraftBlock(principal, dashboardId, blockId)
    return lintWarnings.length > 0 ? { ...result, lintWarnings } : result
  }
  const withDashboardLint = async <T extends { applied: boolean }>(result: T) => {
    if (!result.applied) return result
    const { dashboardId } = editedDraft(draft)
    const lintWarnings = await engine.lintDraftDashboard(principal, dashboardId)
    return lintWarnings.length > 0 ? { ...result, lintWarnings } : result
  }
  return {
    get_draft: tool({
      description:
        "Read the draft being edited, as the user's canvas shows it: its whole definition (filters and every block " +
        "with its SQL and options) and each widget's problem, run with the filter values on screen.",
      inputSchema: z.object({}),
      execute: () => draftForAgent(engine, principal, editedDraft(draft)),
    }),

    add_block: tool({
      description:
        'Add a widget or text block to the draft, before the block named in before, or last. Its query is run ' +
        'first; on errors the draft stays as it was and the errors are returned.',
      inputSchema: z.object({
        block: blockShape,
        before: z
          .string()
          .optional()
          .describe('The id of the block to put it before; leave out to add it last'),
      }),
      execute: async ({ block, before }) => {
        const added = withInferredBlockClock(toBlockDef(block))
        const result = await edit({ kind: 'add', block: added, before })
        return withBlockLint(result, added.id)
      },
    }),

    update_block: tool({
      description:
        'Change fields of one block in the draft: set only those that change; null clears one (its default ' +
        'applies). A widget stays a widget and text stays text, and the id stays. A widget is run with its ' +
        'change first; on errors the draft stays as it was and the errors are returned.',
      inputSchema: z.object({ id: z.string(), set: blockChanges }),
      execute: async ({ id, set }) => {
        const nextSet = await withInferredUpdateClock(engine, principal, draft, id, set)
        const result = await edit({ kind: 'update', id, set: nextSet })
        return withBlockLint(result, id)
      },
    }),

    move_block: tool({
      description: 'Move one block of the draft before the block named in before, or to the end.',
      inputSchema: z.object({
        id: z.string(),
        before: z
          .string()
          .optional()
          .describe('The id of the block to put it before; leave out to move it last'),
      }),
      execute: ({ id, before }) => edit({ kind: 'move', id, before }),
    }),

    remove_block: tool({
      description: 'Remove one block from the draft. The user can undo it.',
      inputSchema: z.object({ id: z.string() }),
      execute: ({ id }) => edit({ kind: 'remove', id }),
    }),

    set_dashboard: tool({
      description:
        "Set the draft's own settings: its title, description (empty clears it), currency, syncColors or " +
        'seriesColors (null or {} clears it). Filters are set one at a time with set_filter.',
      inputSchema: z.object({
        title: dashboardShape.shape.title.optional(),
        description: dashboardShape.shape.description,
        currency: dashboardShape.shape.currency,
        syncColors: dashboardShape.shape.syncColors,
        seriesColors: dashboardShape.shape.seriesColors.nullable().optional(),
      }),
      execute: (settings) => {
        if (Object.values(settings).every((value) => value === undefined)) {
          throw new Error('Send at least one of title, description, currency, syncColors or seriesColors.')
        }
        return edit({ kind: 'settings', ...settings })
      },
    }),

    set_filter: tool({
      description:
        "Add one filter to the draft's filter bar, last or before the filter named in before, or replace the " +
        'filter of its id in its place with this whole one. The other filters stay as the draft has them. Every ' +
        'widget runs with it first; on errors the draft stays as it was and the errors are returned.',
      inputSchema: z.object({
        filter: filterShape,
        before: z
          .string()
          .optional()
          .describe('The id of the filter to put it before; leave out to add it last or keep its place'),
      }),
      execute: async ({ filter, before }) =>
        withDashboardLint(await edit({ kind: 'filter', filter, before })),
    }),

    remove_filter: tool({
      description:
        "Remove one filter from the draft's filter bar. Update the widgets that read it first: one that reads it " +
        'outside [[ ]] would no longer run, and the removal is refused with its error.',
      inputSchema: z.object({ id: z.string() }),
      execute: async ({ id }) => withDashboardLint(await edit({ kind: 'removeFilter', id })),
    }),
  }
}

export const DRAFT_TOOLS = [
  'get_draft',
  'add_block',
  'update_block',
  'move_block',
  'remove_block',
  'set_dashboard',
  'set_filter',
  'remove_filter',
] as const satisfies readonly (keyof ReturnType<typeof draftTools>)[]

export const EDITING = `The dashboard editor:
- You edit the live draft (saved only on Done). You can't create/delete dashboards, edit models, or touch sources/syncs — tell the user to leave the editor (Done/Discard) for those.
- Edit one block/filter at a time: add_block, update_block (changed fields; null clears), move_block, remove_block, set_filter (before readers), remove_filter (after updating readers), set_dashboard, get_draft.
- User edits happen between turns: when it has changed, the latest message's context note carries the whole draft; work from the newest draft shown, never older drafts/tool outputs. "This"/"it" = selected block.
- Prefer widget fields over SQL. A goal or target on a kpi is its goal field; on a chart it is a referenceLines entry. Change SQL only for query logic (bucket, split, previous, sparkline).
- For unsupported styling (point annotations, fonts, gradients), say plainly that widgets can't do that yet, do the closest thing they can, never fake in SQL/markdown.
- Check data with list_tables, run_query, get_model. Keep replies short.`

function editedDraft(draft: DraftScope | undefined) {
  if (draft) return draft
  throw new Error('This tool works only in the dashboard editor, on the draft of the dashboard being edited.')
}

function stringField(record: Record<string, unknown>, key: string) {
  const value = record[key]
  return typeof value === 'string' ? value : ''
}

function canInferClockForBlock(block: BlockDef | undefined) {
  return (
    block !== undefined && block.type !== 'text' && block.clock === undefined && !block.completePeriodsOnly
  )
}

async function withInferredUpdateClock(
  engine: Engine,
  principal: Principal,
  draft: DraftScope | undefined,
  id: string,
  set: Record<string, unknown>,
) {
  if (set.clock !== undefined || set.completePeriodsOnly === true) return set
  const clock = inferSqlClock(`${stringField(set, 'rows')}\n${stringField(set, 'sql')}`)
  if (!clock) return set
  const { dashboardId } = editedDraft(draft)
  const current = await engine.dashboardDraft(principal, dashboardId).catch(() => null)
  const existing = current?.dashboard.blocks.find((block) => block.id === id)
  return canInferClockForBlock(existing) ? { ...set, clock } : set
}

async function draftForAgent(engine: Engine, principal: Principal, draft: DraftScope) {
  const view = await engine.dashboardDraft(principal, draft.dashboardId, draft.filterValues)
  const problems = view.widgets.flatMap((widget) =>
    widget.error ? [{ widget: widget.id, error: widget.error }] : [],
  )
  return { dashboard: view.dashboard, problems }
}
