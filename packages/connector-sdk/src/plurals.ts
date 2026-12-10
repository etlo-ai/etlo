const INVARIANT = new Set([
  'analytics',
  'data',
  'details',
  'media',
  'metadata',
  'news',
  'sales',
  'series',
  'species',
  'stats',
])

const IRREGULAR: Record<string, string> = {
  aliases: 'alias',
  analyses: 'analysis',
  buses: 'bus',
  caches: 'cache',
  canvases: 'canvas',
  children: 'child',
  cookies: 'cookie',
  criteria: 'criterion',
  ids: 'id',
  indices: 'index',
  leaves: 'leaf',
  men: 'man',
  movies: 'movie',
  people: 'person',
  statuses: 'status',
  women: 'woman',
}

const SINGULAR_TO_PLURAL = new Map(Object.entries(IRREGULAR).map(([plural, singular]) => [singular, plural]))

function singularWord(word: string) {
  if (INVARIANT.has(word) || SINGULAR_TO_PLURAL.has(word)) return word
  const irregular = IRREGULAR[word]
  if (irregular) return irregular
  if (word.length <= 3) return word
  if (word.endsWith('ies')) return `${word.slice(0, -3)}y`
  if (/(ss|sh|ch|x|zz)es$/.test(word)) return word.slice(0, -2)
  if (/(ss|us|is)$/.test(word)) return word
  if (word.endsWith('s')) return word.slice(0, -1)
  return word
}

export function singular(name: string) {
  return name.split('_').map(singularWord).join('_')
}

export function looksPlural(name: string) {
  const words = name.split('_').filter((word) => !/^\d+$/.test(word))
  const last = words.at(-1) ?? ''
  return singularWord(last) !== last
}
