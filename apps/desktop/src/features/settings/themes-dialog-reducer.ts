import type { Theme } from '@etlo/theme'
import type { ThemeImport } from '~/lib/desktop'

type ChosenDialog =
  | { kind: 'rename'; theme: Theme }
  | { kind: 'delete'; folder: string; name: string }
  | { kind: 'import'; offer: ThemeImport }

export interface Failure {
  title: string
  message: string
}

export type ThemesDialog =
  | ChosenDialog
  | { kind: 'failure'; failure: Failure; over: ChosenDialog | undefined }
  | undefined

export type ThemesDialogEvent =
  | { type: 'rename-chosen'; theme: Theme }
  | { type: 'delete-chosen'; folder: string; name: string }
  | { type: 'import-picker-answered'; offer: ThemeImport | null }
  | { type: 'action-failed'; failure: Failure }
  | { type: 'rename-submitted' }
  | { type: 'delete-confirmed' }
  | { type: 'import-confirmed' }
  | { type: 'dialog-closed' }
  | { type: 'failure-dismissed' }

export function themesDialogReducer(dialog: ThemesDialog, event: ThemesDialogEvent): ThemesDialog {
  switch (event.type) {
    case 'rename-chosen':
      return withChosen(dialog, { kind: 'rename', theme: event.theme })
    case 'delete-chosen':
      return withChosen(dialog, { kind: 'delete', folder: event.folder, name: event.name })
    case 'import-picker-answered':
      return event.offer ? withChosen(dialog, { kind: 'import', offer: event.offer }) : dialog
    case 'action-failed':
      return { kind: 'failure', failure: event.failure, over: chosenShown(dialog) }
    case 'rename-submitted':
    case 'delete-confirmed':
    case 'import-confirmed':
    case 'dialog-closed':
      return withChosen(dialog, undefined)
    case 'failure-dismissed':
      return chosenShown(dialog)
  }
}

const withChosen = (dialog: ThemesDialog, chosen: ChosenDialog | undefined): ThemesDialog =>
  dialog?.kind === 'failure' ? { ...dialog, over: chosen } : chosen

export const chosenShown = (dialog: ThemesDialog): ChosenDialog | undefined =>
  dialog?.kind === 'failure' ? dialog.over : dialog

export const failureShown = (dialog: ThemesDialog): Failure | undefined =>
  dialog?.kind === 'failure' ? dialog.failure : undefined

type ExitSlot<T> =
  | { kind: 'closed' }
  | { kind: 'open'; value: T; session: number }
  | { kind: 'closing'; value: T; session: number }

export interface ThemesDialogExitState {
  dialog: ThemesDialog
  chosen: ExitSlot<ChosenDialog>
  failure: ExitSlot<Failure>
  nextSession: number
}

export type ThemesDialogExitEvent = ThemesDialogEvent | { type: 'chosen-exited' } | { type: 'failure-exited' }

export const INITIAL_THEMES_DIALOG_EXIT: ThemesDialogExitState = {
  dialog: undefined,
  chosen: { kind: 'closed' },
  failure: { kind: 'closed' },
  nextSession: 1,
}

function advanceSlot<T>(
  slot: ExitSlot<T>,
  nextValue: T | undefined,
  nextSession: number,
): { slot: ExitSlot<T>; nextSession: number } {
  if (nextValue !== undefined) {
    if (slot.kind === 'open' && slot.value === nextValue) return { slot, nextSession }
    return { slot: { kind: 'open', value: nextValue, session: nextSession }, nextSession: nextSession + 1 }
  }
  if (slot.kind === 'open') {
    return { slot: { kind: 'closing', value: slot.value, session: slot.session }, nextSession }
  }
  return { slot, nextSession }
}

export function themesDialogExitReducer(
  state: ThemesDialogExitState,
  event: ThemesDialogExitEvent,
): ThemesDialogExitState {
  if (event.type === 'chosen-exited') {
    return state.chosen.kind === 'closing' ? { ...state, chosen: { kind: 'closed' } } : state
  }
  if (event.type === 'failure-exited') {
    return state.failure.kind === 'closing' ? { ...state, failure: { kind: 'closed' } } : state
  }
  const nextDialog = themesDialogReducer(state.dialog, event)
  const chosenStep = advanceSlot(state.chosen, chosenShown(nextDialog), state.nextSession)
  const failureStep = advanceSlot(state.failure, failureShown(nextDialog), chosenStep.nextSession)
  return {
    dialog: nextDialog,
    chosen: chosenStep.slot,
    failure: failureStep.slot,
    nextSession: failureStep.nextSession,
  }
}

export function shownChosenDialog(
  state: ThemesDialogExitState,
): { dialog: ChosenDialog; open: boolean; session: number } | undefined {
  if (state.chosen.kind === 'closed') return undefined
  return {
    dialog: state.chosen.value,
    open: state.chosen.kind === 'open',
    session: state.chosen.session,
  }
}

export function shownFailureDialog(
  state: ThemesDialogExitState,
): { failure: Failure; open: boolean } | undefined {
  if (state.failure.kind === 'closed') return undefined
  return {
    failure: state.failure.value,
    open: state.failure.kind === 'open',
  }
}
