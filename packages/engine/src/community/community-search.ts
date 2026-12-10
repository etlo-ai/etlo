import type { ConnectorCategory } from '@etlo/connector-sdk'

export interface CommunityQuery {
  text?: string
  category?: ConnectorCategory
}

interface Searchable {
  id: string
  name: string
  description: string | null
  category: ConnectorCategory | null
}

const WEIGHTS = { name: 3, category: 2, description: 1 }

function wordsOf(text: string) {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean)
}

function score(connector: Searchable, words: string[]) {
  const name = `${connector.id} ${connector.name}`.toLowerCase()
  const category = connector.category?.replaceAll('_', ' ')
  const description = connector.description?.toLowerCase()
  let total = 0
  for (const word of words) {
    if (name.includes(word)) total += WEIGHTS.name
    if (category?.includes(word)) total += WEIGHTS.category
    if (description?.includes(word)) total += WEIGHTS.description
  }
  return total
}

export function searchCommunity<T extends Searchable>(connectors: T[], query: CommunityQuery): T[] {
  const inCategory = query.category
    ? connectors.filter((connector) => connector.category === query.category)
    : connectors
  const words = query.text ? wordsOf(query.text) : []
  if (words.length === 0) return inCategory
  const scored = inCategory.map((connector) => ({ connector, score: score(connector, words) }))
  const matching = scored.filter((match) => match.score > 0)
  matching.sort((a, b) => b.score - a.score || a.connector.name.localeCompare(b.connector.name))
  return matching.map((match) => match.connector)
}
