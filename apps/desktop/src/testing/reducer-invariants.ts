import { BLUR_RANGE, GRADIENT_STOPS, RADIUS_RANGE, TINT_FLOOR, type Theme } from '@etlo/theme'
import type { ChatThreadsState } from '~/features/chat/chat-threads-reducer'
import type { DashboardEditorState } from '~/features/dashboard-editor/draft/dashboard-editor-reducer'
import type { TabsState } from '~/features/shell/tabs-reducer'
import type { ThemeEditorState } from '~/features/theme-editor/theme-editor-reducer'

const MAX_CLOSED_TABS = 20
const MAX_DRAFT_STEPS = 100

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(`Reducer invariant violated: ${message}`)
}

export function reduceAndCheck<State, Event, Extra extends unknown[]>(
  reducer: (state: State, event: Event, ...extra: Extra) => State,
  assertInvariants: (state: State) => void,
): (state: State, event: Event, ...extra: Extra) => State {
  return function checkedReducer(state: State, event: Event, ...extra: Extra): State {
    const next = reducer(state, event, ...extra)
    assertInvariants(next)
    return next
  }
}

function tabNumberOf(id: string): number | undefined {
  if (!id.startsWith('tab-')) return undefined
  const parsed = Number(id.slice(4))
  return Number.isInteger(parsed) ? parsed : undefined
}

export function assertTabsInvariants(state: TabsState): void {
  check(state.tabs.length >= 1, 'tabs must contain at least one open tab')
  check(
    state.tabs.some((tab) => tab.id === state.activeId),
    `activeId "${state.activeId}" must exist in tabs`,
  )
  const seenIds = new Set<string>()
  let seenUnpinned = false
  for (const tab of state.tabs) {
    check(!seenIds.has(tab.id), `duplicate tab id "${tab.id}"`)
    seenIds.add(tab.id)
    if (tab.pinned) {
      check(!seenUnpinned, `pinned tab "${tab.id}" appears after an unpinned tab`)
    } else {
      seenUnpinned = true
    }
    const number = tabNumberOf(tab.id)
    if (number !== undefined) {
      check(number < state.nextId, `tab id "${tab.id}" must be below nextId ${state.nextId}`)
    }
  }
  check(
    state.closed.length <= MAX_CLOSED_TABS,
    `closed stack length ${state.closed.length} exceeds cap ${MAX_CLOSED_TABS}`,
  )
  for (const entry of state.closed) {
    check(Number.isInteger(entry.index) && entry.index >= 0, `closed tab index ${entry.index} must be >= 0`)
  }
  check(Number.isInteger(state.nextId) && state.nextId >= 2, `nextId ${state.nextId} must be an integer >= 2`)
}

export function assertChatThreadsInvariants(state: ChatThreadsState): void {
  if (state.selection.kind === 'new') {
    check(
      Number.isInteger(state.selection.n) && state.selection.n >= 0,
      `new chat counter ${state.selection.n} must be a non-negative integer`,
    )
  } else {
    check(state.selection.id.length > 0, 'selected thread id must be non-empty')
  }
  if (state.waiting.prompts.length > 0) {
    check(
      state.selection.kind === 'new',
      `waiting prompts cannot target stored thread "${state.selection.kind === 'thread' ? state.selection.id : ''}"`,
    )
  }
  for (const prompt of state.waiting.prompts) {
    check(prompt.text.length > 0, 'queued prompt text must be non-empty')
  }
}

function assertUniqueIds(ids: readonly string[], label: string): void {
  const seen = new Set<string>()
  for (const id of ids) {
    check(!seen.has(id), `duplicate ${label} id "${id}"`)
    seen.add(id)
  }
}

export function assertDashboardEditorInvariants(state: DashboardEditorState): void {
  check(!(state.leaving && state.startingOver), 'editor cannot be leaving and startingOver simultaneously')
  const { stack } = state
  if (stack === null) return
  check(
    stack.past.length <= MAX_DRAFT_STEPS,
    `draft past length ${stack.past.length} exceeds cap ${MAX_DRAFT_STEPS}`,
  )
  assertUniqueIds(
    stack.current.blocks.map((block) => block.id),
    'block',
  )
  assertUniqueIds(
    (stack.current.filters ?? []).map((filter) => filter.id),
    'filter',
  )
  if (state.selection.kind === 'block') {
    const selectedBlockId = state.selection.id
    check(
      stack.current.blocks.some((block) => block.id === selectedBlockId),
      `selected block "${selectedBlockId}" does not exist in current draft`,
    )
  }
  if (state.selection.kind === 'filter') {
    const selectedFilterId = state.selection.id
    check(
      (stack.current.filters ?? []).some((filter) => filter.id === selectedFilterId),
      `selected filter "${selectedFilterId}" does not exist in current draft`,
    )
  }
  if (stack.agent !== undefined) {
    check(stack.agent.turnId.length > 0, 'agent mark turnId must be non-empty')
    check(stack.past.length >= 1, 'agent mark requires at least one past entry for undo')
  }
}

function assertBackdropInvariants(appearance: 'light' | 'dark', variant: NonNullable<Theme['light']>): void {
  const { backdrop } = variant
  if (!backdrop) return
  check(
    backdrop.blur >= BLUR_RANGE.min && backdrop.blur <= BLUR_RANGE.max,
    `${appearance} backdrop blur ${backdrop.blur} out of range [${BLUR_RANGE.min}, ${BLUR_RANGE.max}]`,
  )
  check(
    backdrop.tint >= TINT_FLOOR && backdrop.tint <= 100,
    `${appearance} backdrop tint ${backdrop.tint} out of range [${TINT_FLOOR}, 100]`,
  )
  if (!backdrop.gradient) return
  const { angle, stops } = backdrop.gradient
  check(angle >= 0 && angle <= 360, `${appearance} gradient angle ${angle} out of range [0, 360]`)
  check(
    stops.length >= GRADIENT_STOPS.min && stops.length <= GRADIENT_STOPS.max,
    `${appearance} gradient stop count ${stops.length} out of range [${GRADIENT_STOPS.min}, ${GRADIENT_STOPS.max}]`,
  )
  for (let index = 0; index < stops.length; index++) {
    const stop = stops[index]!
    check(
      stop.at >= 0 && stop.at <= 100,
      `${appearance} gradient stop ${index} position ${stop.at} out of range`,
    )
    if (index > 0) {
      const previous = stops[index - 1]!
      check(previous.at <= stop.at, `${appearance} gradient stops out of order: ${previous.at} > ${stop.at}`)
    }
  }
}

function assertDraftThemeInvariants(draft: Theme): void {
  const { contrast } = draft.seeds
  check(
    Number.isInteger(contrast) && contrast >= 0 && contrast <= 100,
    `contrast ${contrast} out of [0, 100]`,
  )
  if (draft.radius !== undefined) {
    check(
      draft.radius >= RADIUS_RANGE.min && draft.radius <= RADIUS_RANGE.max,
      `radius ${draft.radius} out of [${RADIUS_RANGE.min}, ${RADIUS_RANGE.max}]`,
    )
  }
  if (draft.light) assertBackdropInvariants('light', draft.light)
  if (draft.dark) assertBackdropInvariants('dark', draft.dark)
}

function assertSavingThemeInvariants(state: Extract<ThemeEditorState, { status: 'saving' }>): void {
  check(state.drafting.error === undefined, 'saving state must not carry a stale error')
  check(
    state.saving.name.length > 0 && state.saving.name === state.saving.name.trim(),
    `saving theme name "${state.saving.name}" must be trimmed and non-empty`,
  )
  check(state.saving.id.length > 0, 'saving theme id must be non-empty')
  check(new Set(state.picks).size === state.picks.length, 'saving picks must not contain duplicates')
  for (const appearance of state.picks) {
    check(state.saving[appearance] !== undefined, `saving pick "${appearance}" is missing from saved theme`)
  }
  const referencedImages = new Set(
    [state.saving.light?.backdrop?.image, state.saving.dark?.backdrop?.image].filter(
      (image): image is string => image !== undefined,
    ),
  )
  for (const imageName of Object.keys(state.images)) {
    check(referencedImages.has(imageName), `orphaned image "${imageName}" in saving payload`)
  }
}

export function assertThemeEditorInvariants(state: ThemeEditorState): void {
  if (state.status === 'closed') return
  const { drafting } = state
  check(
    drafting.draft[drafting.variant] !== undefined,
    `active variant "${drafting.variant}" is missing from draft theme`,
  )
  assertDraftThemeInvariants(drafting.draft)
  const expectedCss = drafting.css.trim() === '' ? undefined : drafting.css
  check(drafting.draft.css === expectedCss, 'draft.css must stay synchronized with drafting.css')
  if (state.status === 'saving') assertSavingThemeInvariants(state)
}
