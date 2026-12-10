import type { SpecProblem } from '../declarative/interpreter.ts'

export const DEFAULT_COMMUNITY_AUTHOR = 'etlo'

export const RESERVED_COMMUNITY_AUTHORS: readonly string[] = [
  'etlo',
  'official',
  'admin',
  'system',
  'community',
  'staff',
  'support',
]

const RESERVED_SET = new Set(RESERVED_COMMUNITY_AUTHORS)

export const COMMUNITY_AUTHOR_PATTERN = /^[a-z0-9][a-z0-9_-]{0,38}$/
export const COMMUNITY_SLUG_PATTERN = /^[a-z0-9][a-z0-9_]{0,62}$/
export const COMMUNITY_ID_PATTERN = /^@([a-z0-9][a-z0-9_-]{0,38})\/([a-z0-9][a-z0-9_]{0,62})$/
export const COMMUNITY_TOKEN_HASH_PATTERN = /^[a-f0-9]{64}$/

export interface ParsedCommunityId {
  author: string
  slug: string
}

export function parseCommunityId(id: string): ParsedCommunityId | null {
  const match = COMMUNITY_ID_PATTERN.exec(id)
  const author = match?.[1]
  const slug = match?.[2]
  if (!author || !slug) return null
  return { author, slug }
}

export function isCommunityId(id: string): boolean {
  return COMMUNITY_ID_PATTERN.test(id)
}

export function normalizeCommunityAuthor(input: string): string {
  return input.trim().replace(/^@/, '').toLowerCase()
}

export function isCommunityAuthor(author: string): boolean {
  return COMMUNITY_AUTHOR_PATTERN.test(author)
}

export function normalizeCommunitySlug(input: string): string {
  return input.trim().toLowerCase()
}

export function isCommunitySlug(slug: string): boolean {
  return COMMUNITY_SLUG_PATTERN.test(slug)
}

export function communitySlugProblem(slug: string): SpecProblem | null {
  if (!isCommunitySlug(slug)) {
    return {
      path: ['slug'],
      message: `Slug "${slug}" must start with a letter or digit and use only lowercase letters, digits, or underscores.`,
    }
  }
  return null
}

export function isReservedCommunityAuthor(author: string): boolean {
  return RESERVED_SET.has(author)
}

export function communityHandleProblem(handle: string): SpecProblem | null {
  if (!isCommunityAuthor(handle)) {
    return {
      path: ['author'],
      message: `Handle "${handle}" must start with a letter or digit and use only lowercase letters, digits, hyphens or underscores.`,
    }
  }
  if (isReservedCommunityAuthor(handle)) {
    return { path: ['author'], message: `The handle "@${handle}" is reserved. Choose another.` }
  }
  return null
}

export function communityClaimProblem(handle: string, tokenHash: string): SpecProblem | null {
  const handleProblem = communityHandleProblem(handle)
  if (handleProblem) return handleProblem
  if (!COMMUNITY_TOKEN_HASH_PATTERN.test(tokenHash)) {
    return { path: ['tokenHash'], message: 'The publishing key hash is invalid.' }
  }
  return null
}

export function formatCommunityId(author: string, slug: string): string {
  return `@${author}/${slug}`
}

export function communitySlugOf(id: string): string {
  return parseCommunityId(id)?.slug ?? id
}

export function communityAuthorOf(id: string): string | null {
  return parseCommunityId(id)?.author ?? null
}

export function communityUrlPath(prefix: string, id: string): string {
  const parsed = parseCommunityId(id)
  if (parsed) {
    return `${prefix}/@${encodeURIComponent(parsed.author)}/${encodeURIComponent(parsed.slug)}`
  }
  return `${prefix}/${encodeURIComponent(id)}`
}

export function nextPatch(version: string | null): string | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version ?? '')
  if (!match) return null
  return `${match[1]}.${match[2]}.${Number(match[3]) + 1}`
}
