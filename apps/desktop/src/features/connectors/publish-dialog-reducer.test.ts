import { expect, test } from 'bun:test'
import {
  authorToPublish,
  closedPublishDialog,
  publishDialogReducer,
  slugToPublish,
  slugWasEdited,
  versionToPublish,
  type PublishDialog,
  type PublishDialogEvent,
} from '~/features/connectors/publish-dialog-reducer'

const problems = [{ path: ['version'], message: 'Version 1.0.1 is already published' }]
const opened: PublishDialogEvent = { type: 'opened', version: '1.0.1' }
const closed: PublishDialogEvent = { type: 'closed' }
const asked: PublishDialogEvent = { type: 'publish-asked' }
const refused: PublishDialogEvent = {
  type: 'publish-answered',
  outcome: { published: false, problems, commit: null },
}
const published: PublishDialogEvent = {
  type: 'publish-answered',
  outcome: { published: true, id: 'stripe', version: '1.0.1', commit: 'c1' },
}
const failed: PublishDialogEvent = { type: 'publish-failed' }

const after = (events: PublishDialogEvent[]) =>
  events.reduce<PublishDialog>(publishDialogReducer, closedPublishDialog('1.0.1'))

test('the dialog starts closed, holding an empty handle, slug, and next patch number', () => {
  expect(after([])).toEqual({
    open: false,
    author: '',
    slug: '',
    slugEdited: false,
    version: '1.0.1',
    problems: [],
    asked: false,
  })
})

test('typing a slug marks it edited, normalizes it, and reopening resets the edited flag', () => {
  const edited = after([
    { type: 'opened', version: '1.0.1', slug: 'scryfall_bulk' },
    { type: 'slug-typed', slug: ' Scryfall ' },
  ])
  expect(slugWasEdited(edited)).toBe(true)
  expect(slugToPublish(edited)).toBe('scryfall')

  const reopened = publishDialogReducer(edited, { type: 'opened', version: '2.0.0', slug: 'scryfall_bulk' })
  expect(slugWasEdited(reopened)).toBe(false)
  expect(slugToPublish(reopened)).toBe('scryfall_bulk')
})

test('the author published is normalized without @ or spaces', () => {
  expect(authorToPublish(after([opened, { type: 'author-typed', author: ' @Alice ' }]))).toBe('alice')
  expect(authorToPublish(after([opened, { type: 'author-typed', author: '  ' }]))).toBe('')
})

test('opening it fills in the next patch number again, over what was typed', () => {
  const dialog = after([opened, { type: 'version-typed', version: '2.0.0' }, closed, opened])
  expect(dialog.open).toBe(true)
  expect(dialog.version).toBe('1.0.1')
})

test('the version published is the one typed, without its spaces', () => {
  expect(versionToPublish(after([opened, { type: 'version-typed', version: ' 1.2.0 ' }]))).toBe('1.2.0')
  expect(versionToPublish(after([opened, { type: 'version-typed', version: '  ' }]))).toBe('')
})

test('a refused publish shows its problems and keeps the dialog open', () => {
  const dialog = after([opened, asked, refused])
  expect(dialog.open).toBe(true)
  expect(dialog.problems).toEqual(problems)
})

test('publishing again clears the problems shown', () => {
  expect(after([opened, asked, refused, asked]).problems).toEqual([])
})

test('a publish that goes through closes the dialog', () => {
  expect(after([opened, asked, published]).open).toBe(false)
})

test('a publish that failed keeps the dialog open with nothing shown, and a late answer after it does nothing', () => {
  const dialog = after([opened, asked, failed])
  expect(dialog.open).toBe(true)
  expect(dialog.problems).toEqual([])
  expect(after([opened, asked, failed, published]).open).toBe(true)
})

test('reopening the dialog clears the problems of the last publish', () => {
  expect(after([opened, asked, refused, closed, opened]).problems).toEqual([])
})

test('an answer that comes after the dialog was closed leaves it closed with nothing shown', () => {
  expect(after([opened, asked, closed, refused])).toEqual(closedPublishDialog('1.0.1'))
  expect(after([opened, asked, closed, published])).toEqual(closedPublishDialog('1.0.1'))
})

test('an answer that comes after the dialog was closed and opened again does not act on the new one', () => {
  expect(after([opened, asked, closed, opened, refused]).problems).toEqual([])
  expect(after([opened, asked, closed, opened, published]).open).toBe(true)
})
