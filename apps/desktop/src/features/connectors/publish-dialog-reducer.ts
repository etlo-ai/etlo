import { normalizeCommunityAuthor, normalizeCommunitySlug } from '@etlo/connector-sdk/community-id'
import type { PublishOutcome } from '~/lib/engine'

type Problems = Extract<PublishOutcome, { published: false }>['problems']

export interface PublishDialog {
  open: boolean
  author: string
  slug: string
  slugEdited: boolean
  version: string
  problems: Problems
  asked: boolean
}

export type PublishDialogEvent =
  | { type: 'opened'; version: string; slug?: string; author?: string }
  | { type: 'closed' }
  | { type: 'author-typed'; author: string }
  | { type: 'slug-typed'; slug: string }
  | { type: 'version-typed'; version: string }
  | { type: 'publish-asked' }
  | { type: 'publish-answered'; outcome: PublishOutcome }
  | { type: 'publish-failed' }

export const closedPublishDialog = (version: string, author = '', slug = ''): PublishDialog => ({
  open: false,
  author,
  slug,
  slugEdited: false,
  version,
  problems: [],
  asked: false,
})

export function publishDialogReducer(dialog: PublishDialog, event: PublishDialogEvent): PublishDialog {
  switch (event.type) {
    case 'opened':
      return {
        open: true,
        author: event.author ?? dialog.author,
        slug: event.slug ?? dialog.slug,
        slugEdited: false,
        version: event.version,
        problems: [],
        asked: false,
      }
    case 'closed':
      return { ...dialog, open: false, asked: false }
    case 'author-typed':
      return { ...dialog, author: event.author }
    case 'slug-typed':
      return { ...dialog, slug: event.slug, slugEdited: true }
    case 'version-typed':
      return { ...dialog, version: event.version }
    case 'publish-asked':
      return { ...dialog, problems: [], asked: true }
    case 'publish-answered':
      return dialog.asked ? answered(dialog, event.outcome) : dialog
    case 'publish-failed':
      return { ...dialog, asked: false }
  }
}

const answered = (dialog: PublishDialog, outcome: PublishOutcome): PublishDialog =>
  outcome.published
    ? { ...dialog, open: false, asked: false }
    : { ...dialog, problems: outcome.problems, asked: false }

export const publishDialogOpen = (dialog: PublishDialog) => dialog.open

export const authorTyped = (dialog: PublishDialog) => dialog.author

export const slugTyped = (dialog: PublishDialog) => dialog.slug

export const slugWasEdited = (dialog: PublishDialog) => dialog.slugEdited

export const versionTyped = (dialog: PublishDialog) => dialog.version

export const problemsShown = (dialog: PublishDialog) => dialog.problems

export const authorToPublish = (dialog: PublishDialog) => normalizeCommunityAuthor(dialog.author)

export const slugToPublish = (dialog: PublishDialog) => normalizeCommunitySlug(dialog.slug)

export const versionToPublish = (dialog: PublishDialog) => dialog.version.trim()
