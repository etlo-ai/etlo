import { expect, test } from 'bun:test'
import { BUILT_IN_THEMES } from '@etlo/theme'
import {
  chosenShown,
  failureShown,
  INITIAL_THEMES_DIALOG_EXIT,
  shownChosenDialog,
  shownFailureDialog,
  themesDialogExitReducer,
  themesDialogReducer,
  type ThemesDialog,
  type ThemesDialogEvent,
  type ThemesDialogExitEvent,
  type ThemesDialogExitState,
} from '~/features/settings/themes-dialog-reducer'
import type { ThemeImport } from '~/lib/desktop'

const harbor = { ...BUILT_IN_THEMES[0]!, id: 'harbor', name: 'Harbor' }
const offer: ThemeImport = { file: '{}', theme: harbor, existing: undefined }

const renameChosen: ThemesDialogEvent = { type: 'rename-chosen', theme: harbor }
const deleteChosen: ThemesDialogEvent = { type: 'delete-chosen', folder: 'harbor', name: 'Harbor' }
const fileChosen: ThemesDialogEvent = { type: 'import-picker-answered', offer }
const pickerCancelled: ThemesDialogEvent = { type: 'import-picker-answered', offer: null }
const failed = (title: string): ThemesDialogEvent => ({
  type: 'action-failed',
  failure: { title, message: 'Disk full.' },
})
const closed: ThemesDialogEvent = { type: 'dialog-closed' }
const dismissed: ThemesDialogEvent = { type: 'failure-dismissed' }

const after = (events: ThemesDialogEvent[]) => events.reduce<ThemesDialog>(themesDialogReducer, undefined)

test('no dialog is open at first', () => {
  expect(after([])).toBeUndefined()
})

test('Rename… opens the rename dialog for that theme, and Cancel closes it', () => {
  expect(after([renameChosen])).toEqual({ kind: 'rename', theme: harbor })
  expect(after([renameChosen, closed])).toBeUndefined()
})

test('a rename submitted closes the dialog', () => {
  expect(after([renameChosen, { type: 'rename-submitted' }])).toBeUndefined()
})

test('Delete… asks first, and the delete confirmed or cancelled closes the question', () => {
  expect(after([deleteChosen])).toEqual({ kind: 'delete', folder: 'harbor', name: 'Harbor' })
  expect(after([deleteChosen, { type: 'delete-confirmed' }])).toBeUndefined()
  expect(after([deleteChosen, closed])).toBeUndefined()
})

test('a file chosen in the import picker opens the import dialog with its offer', () => {
  expect(after([fileChosen])).toEqual({ kind: 'import', offer })
})

test('the import picker cancelled opens nothing', () => {
  expect(after([pickerCancelled])).toBeUndefined()
})

test('an import confirmed or cancelled closes the import dialog', () => {
  expect(after([fileChosen, { type: 'import-confirmed' }])).toBeUndefined()
  expect(after([fileChosen, closed])).toBeUndefined()
})

test('an action that failed shows what went wrong until OK', () => {
  expect(after([failed("Couldn't export Harbor")])).toEqual({
    kind: 'failure',
    failure: { title: "Couldn't export Harbor", message: 'Disk full.' },
    over: undefined,
  })
  expect(after([failed("Couldn't export Harbor"), dismissed])).toBeUndefined()
})

test('an import that failed after its dialog closed shows the failure on its own', () => {
  expect(after([fileChosen, { type: 'import-confirmed' }, failed("Couldn't import Harbor")])).toMatchObject({
    kind: 'failure',
    over: undefined,
  })
})

test('a failure that arrives while a dialog is open shows in front of it, and that dialog stays open under it', () => {
  const both = after([renameChosen, failed("Couldn't export Harbor")])
  expect(failureShown(both)).toEqual({ title: "Couldn't export Harbor", message: 'Disk full.' })
  expect(chosenShown(both)).toEqual({ kind: 'rename', theme: harbor })
})

test('OK on a failure in front of a dialog leaves that dialog open', () => {
  expect(after([renameChosen, failed("Couldn't export Harbor"), dismissed])).toEqual({
    kind: 'rename',
    theme: harbor,
  })
})

test('the dialog under a failure closed on its own leaves the failure showing', () => {
  const left = after([renameChosen, failed("Couldn't export Harbor"), closed])
  expect(failureShown(left)).toMatchObject({ title: "Couldn't export Harbor" })
  expect(chosenShown(left)).toBeUndefined()
})

test('one Escape that closes both leaves nothing open', () => {
  expect(after([renameChosen, failed("Couldn't export Harbor"), dismissed, closed])).toBeUndefined()
  expect(after([renameChosen, failed("Couldn't export Harbor"), closed, dismissed])).toBeUndefined()
})

test('a dialog chosen while a failure shows opens beside it, and the failure stays until OK', () => {
  const both = after([failed("Couldn't export Harbor"), deleteChosen])
  expect(failureShown(both)).toMatchObject({ title: "Couldn't export Harbor" })
  expect(chosenShown(both)).toEqual({ kind: 'delete', folder: 'harbor', name: 'Harbor' })
})

test('a second failure takes the first one’s place, in front of the same dialog', () => {
  const both = after([deleteChosen, failed('First'), failed('Second')])
  expect(failureShown(both)).toMatchObject({ title: 'Second' })
  expect(chosenShown(both)).toEqual({ kind: 'delete', folder: 'harbor', name: 'Harbor' })
})

test('the picker cancelled leaves whatever is open as it is', () => {
  expect(failureShown(after([failed('First'), pickerCancelled]))).toMatchObject({ title: 'First' })
})

test('a row’s Rename… picked beside an import offer takes its place, and the offer is gone', () => {
  expect(after([fileChosen, renameChosen])).toEqual({ kind: 'rename', theme: harbor })
  expect(after([fileChosen, renameChosen, closed])).toBeUndefined()
})

test('a row’s Delete… picked beside an import offer takes its place', () => {
  expect(after([fileChosen, deleteChosen])).toEqual({ kind: 'delete', folder: 'harbor', name: 'Harbor' })
})

test('a file chosen with Import… beside an open rename takes its place, and the rename is gone', () => {
  expect(after([renameChosen, fileChosen])).toEqual({ kind: 'import', offer })
  expect(after([renameChosen, fileChosen, closed])).toBeUndefined()
})

test('a file chosen with Import… beside an open delete takes its place', () => {
  expect(after([deleteChosen, fileChosen])).toEqual({ kind: 'import', offer })
})

test('a failure arrives in front of an import offer too, which is still there after OK', () => {
  expect(chosenShown(after([fileChosen, failed("Couldn't export Harbor")]))).toEqual({
    kind: 'import',
    offer,
  })
  expect(after([fileChosen, failed("Couldn't export Harbor"), dismissed])).toEqual({ kind: 'import', offer })
})

test('OK with no failure showing leaves the dialog open', () => {
  expect(after([renameChosen, dismissed])).toEqual({ kind: 'rename', theme: harbor })
})

const afterExit = (events: ThemesDialogExitEvent[]) =>
  events.reduce<ThemesDialogExitState>(themesDialogExitReducer, INITIAL_THEMES_DIALOG_EXIT)

test('closing a chosen dialog keeps it mounted in closing state until chosen-exited clears it', () => {
  const closing = afterExit([renameChosen, closed])
  expect(closing.dialog).toBeUndefined()
  expect(shownChosenDialog(closing)).toEqual({
    dialog: { kind: 'rename', theme: harbor },
    open: false,
    session: 1,
  })
  const exited = themesDialogExitReducer(closing, { type: 'chosen-exited' })
  expect(shownChosenDialog(exited)).toBeUndefined()
})

test('dismissing a failure keeps it mounted in closing state until failure-exited clears it', () => {
  const closing = afterExit([renameChosen, failed("Couldn't export Harbor"), dismissed])
  expect(shownChosenDialog(closing)).toEqual({
    dialog: { kind: 'rename', theme: harbor },
    open: true,
    session: 1,
  })
  expect(shownFailureDialog(closing)).toEqual({
    failure: { title: "Couldn't export Harbor", message: 'Disk full.' },
    open: false,
  })
  const exited = themesDialogExitReducer(closing, { type: 'failure-exited' })
  expect(shownFailureDialog(exited)).toBeUndefined()
})

test('reopening the same dialog mid-fade starts a new session while a failure overlay preserves the open session', () => {
  const opened = afterExit([renameChosen])
  const openedShown = shownChosenDialog(opened)
  const withFailure = themesDialogExitReducer(opened, failed("Couldn't export Harbor"))
  expect(shownChosenDialog(withFailure)?.session).toBe(openedShown?.session)
  const closing = themesDialogExitReducer(opened, closed)
  expect(shownChosenDialog(closing)?.session).toBe(openedShown?.session)
  const reopened = themesDialogExitReducer(closing, renameChosen)
  expect(shownChosenDialog(reopened)).toEqual({
    dialog: { kind: 'rename', theme: harbor },
    open: true,
    session: (openedShown?.session ?? 0) + 1,
  })
  const staleExit = themesDialogExitReducer(reopened, { type: 'chosen-exited' })
  expect(shownChosenDialog(staleExit)?.open).toBe(true)
})
