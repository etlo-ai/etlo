export interface QualifiedTable {
  schema: string
  name: string
}

interface PartRead {
  part: string
  end: number
}

const QUOTE = '"'

const needsQuotes = (part: string) => part.includes('.') || part.includes(QUOTE) || part !== part.trim()

const written = (part: string) =>
  needsQuotes(part) ? `${QUOTE}${part.replaceAll(QUOTE, '""')}${QUOTE}` : part

export const tableEntry = ({ schema, name }: QualifiedTable) => `${written(schema)}.${written(name)}`

function quotedPart(entry: string, from: number): PartRead {
  let part = ''
  let at = from + 1
  for (;;) {
    const quote = entry.indexOf(QUOTE, at)
    if (quote < 0) return { part: part + entry.slice(at), end: entry.length }
    part += entry.slice(at, quote)
    if (entry[quote + 1] !== QUOTE) return { part, end: quote + 1 }
    part += QUOTE
    at = quote + 2
  }
}

function firstPart(entry: string): PartRead {
  if (entry.startsWith(QUOTE)) return quotedPart(entry, 0)
  const dot = entry.indexOf('.')
  return dot < 0 ? { part: entry, end: entry.length } : { part: entry.slice(0, dot), end: dot }
}

export function tableOfEntry(entry: string, defaultSchema: string): QualifiedTable {
  const first = firstPart(entry)
  if (entry[first.end] !== '.') return { schema: defaultSchema, name: first.part }
  const rest = first.end + 1
  const name = entry[rest] === QUOTE ? quotedPart(entry, rest).part : entry.slice(rest)
  return { schema: first.part, name }
}
