export type FilterDraft<Entered> = { entered: Entered; over: string } | undefined

export type FilterDraftLetGo = { type: 'escape-pressed' } | { type: 'committed' } | { type: 'popover-opened' }

export type FilterDraftEvent<Entered> =
  | { type: 'draft-entered'; entered: Entered; committed: string }
  | FilterDraftLetGo
  | { type: 'value-shown'; committed: string }

export function filterDraftReducer<Entered>(
  draft: FilterDraft<Entered>,
  event: FilterDraftEvent<Entered>,
): FilterDraft<Entered> {
  switch (event.type) {
    case 'draft-entered':
      return { entered: event.entered, over: event.committed }
    case 'escape-pressed':
    case 'committed':
    case 'popover-opened':
      return undefined
    case 'value-shown':
      return standsOver(draft, event.committed) ? draft : undefined
  }
}

export const draftShown = <Entered>(draft: FilterDraft<Entered>, committed: string): Entered | undefined =>
  standsOver(draft, committed) ? draft.entered : undefined

const standsOver = <Entered>(
  draft: FilterDraft<Entered>,
  committed: string,
): draft is NonNullable<FilterDraft<Entered>> => draft?.over === committed
