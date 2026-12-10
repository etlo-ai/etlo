import type { BrowseFilter } from '~/features/data/sources/connector-browse'

const WEBSITE_WORDS = ['web', 'site', 'scrap', 'page', 'http', 'html', 'url', 'browser']

export function showsWebsiteEntry({ search, category }: BrowseFilter, matches: number) {
  if (category !== null) return false
  const typed = search.trim().toLowerCase()
  return typed === '' || matches === 0 || WEBSITE_WORDS.some((word) => typed.includes(word))
}

export function showsBuildEntry({ category }: BrowseFilter, matches: number) {
  return category === null || matches === 0
}

export const WEBSITE_REQUEST = 'Build a connector that reads data from the website '

export const BUILD_CONNECTOR_REQUEST = 'Build a connector for '

export function buildConnectorRequest(search: string) {
  return `${BUILD_CONNECTOR_REQUEST}${search.trim()}`
}
