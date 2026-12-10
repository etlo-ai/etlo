import { CATEGORY_LABELS, type Category } from '~/lib/connector-display'
import type { ConnectorSummary } from '~/lib/engine'

export type Browsable = Pick<ConnectorSummary, 'id' | 'name' | 'description' | 'category'> &
  Partial<Pick<ConnectorSummary, 'origin' | 'errors'>>

export interface BrowseFilter {
  search: string
  category: Category | null
}

interface CategoryTab {
  category: Category
  label: string
  count: number
}

export interface BrowseResult<C> {
  connectors: C[]
  categories: CategoryTab[]
  total: number
}

type MatchRank = 0 | 1 | 2

function byDefaultOrder(a: Browsable, b: Browsable) {
  const own = Number(b.origin === 'project') - Number(a.origin === 'project')
  if (own !== 0) return own
  return a.name.localeCompare(b.name)
}

function wordRank(connector: Browsable, word: string): MatchRank | null {
  const name = connector.name.toLowerCase()
  if (name.startsWith(word)) return 0
  if (name.includes(word)) return 1
  const rest = [connector.id]
  if (connector.description) rest.push(connector.description)
  if (connector.category) rest.push(CATEGORY_LABELS[connector.category])
  return rest.join(' ').toLowerCase().includes(word) ? 2 : null
}

function matchRank(connector: Browsable, words: string[]) {
  let best: MatchRank = 2
  for (const word of words) {
    const rank = wordRank(connector, word)
    if (rank === null) return null
    best = Math.min(best, rank) as MatchRank
  }
  return best
}

function categoryTabs(matches: Browsable[], chosen: Category | null) {
  const counts = new Map<Category, number>()
  for (const { category } of matches) {
    if (category) counts.set(category, (counts.get(category) ?? 0) + 1)
  }
  const categories = Object.keys(CATEGORY_LABELS) as Category[]
  return categories
    .filter((category) => counts.has(category) || category === chosen)
    .map((category): CategoryTab => ({
      category,
      label: CATEGORY_LABELS[category],
      count: counts.get(category) ?? 0,
    }))
}

export function browseConnectors<C extends Browsable>(
  connectors: C[],
  filter: BrowseFilter,
): BrowseResult<C> {
  const words = filter.search.toLowerCase().split(/\s+/).filter(Boolean)
  const usable = connectors.filter((connector) => (connector.errors ?? []).length === 0)
  const ranked = usable.flatMap((connector) => {
    const rank = words.length > 0 ? matchRank(connector, words) : 0
    return rank === null ? [] : [{ connector, rank }]
  })
  ranked.sort((a, b) => a.rank - b.rank || byDefaultOrder(a.connector, b.connector))
  const matches = ranked.map((match) => match.connector)
  const shown = filter.category ? matches.filter((c) => c.category === filter.category) : matches
  return { connectors: shown, categories: categoryTabs(matches, filter.category), total: matches.length }
}
