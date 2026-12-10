import type { Identifier, Node, ObjectExpression, Program } from 'estree'
import { readFileSync, statSync } from 'node:fs'
import { resolve } from 'node:path'
import { GLOSSARY_AVOIDED_ENTRIES } from './glossary-data.ts'
import { HELD_AT_SCHEMA, heldEntry } from './held.ts'
import type { Rule } from './index.ts'

interface GlossaryTermsOptions {
  glossary?: string
  unchecked?: Record<string, string>
}

interface AvoidedTerm {
  term: string
  words: string[]
  entry: string
}

function nameWords(name: string) {
  return name
    .replaceAll(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replaceAll(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase())
}

function topLevelParts(list: string) {
  const parts: string[] = []
  let depth = 0
  let part = ''
  for (const char of list) {
    if (char === '(') {
      depth++
    } else if (char === ')') {
      depth--
    } else if (char === ',' && depth === 0) {
      parts.push(part)
      part = ''
    } else if (depth === 0) {
      part += char
    }
  }
  return [...parts, part].map((each) => each.replaceAll(/\s+/g, ' ').trim())
}

export function avoidedTerms(glossary: string): AvoidedTerm[] {
  const terms: AvoidedTerm[] = []
  let entry = ''
  const lines = glossary.split('\n')
  for (const [index, line] of lines.entries()) {
    entry = /^\*\*(.+?)\*\*:/.exec(line)?.[1] ?? entry
    if (!line.startsWith('_Avoid_:')) continue
    const rest = lines.slice(index + 1)
    const end = rest.findIndex((next) => next.trim() === '' || /^(\*\*|_|#)/.test(next))
    const list = [line.slice('_Avoid_:'.length), ...rest.slice(0, end === -1 ? rest.length : end)].join(' ')
    for (const term of topLevelParts(list)) {
      const words = nameWords(term)
      if (words.length > 0) terms.push({ term, words, entry })
    }
  }
  return terms
}

function avoidedTermsFromEntries(
  entries: readonly (readonly [entry: string, term: string])[],
): AvoidedTerm[] {
  const terms: AvoidedTerm[] = []
  for (const [entry, term] of entries) {
    const words = nameWords(term)
    if (words.length > 0) terms.push({ term, words, entry })
  }
  return terms
}

export const DEFAULT_AVOIDED_TERMS: AvoidedTerm[] = avoidedTermsFromEntries(GLOSSARY_AVOIDED_ENTRIES)

const glossaries = new Map<string, { stamp: string; terms: AvoidedTerm[] }>()

function glossaryAt(path: string) {
  const stats = statSync(path, { throwIfNoEntry: false })
  if (!stats) return undefined
  const stamp = `${stats.mtimeMs}:${stats.size}`
  const known = glossaries.get(path)
  if (known?.stamp === stamp) return known.terms
  const terms = avoidedTerms(readFileSync(path, 'utf8'))
  glossaries.set(path, { stamp, terms })
  return terms
}

function runMatchesAt(words: readonly string[], start: number, run: readonly string[]) {
  if (start + run.length > words.length) return false
  for (let j = 1; j < run.length; j++) {
    if (words[start + j] !== run[j]) return false
  }
  return true
}

const indexedCache = new WeakMap<
  AvoidedTerm[],
  Map<string, Map<string, { order: number; term: AvoidedTerm }[]>>
>()

function indexedAvoidedTerms(listed: AvoidedTerm[], unchecked: Record<string, string> | undefined) {
  const keys = unchecked
    ? Object.keys(unchecked)
        .map((k) => k.toLowerCase())
        .sort()
    : []
  const cacheKey = keys.join('\0')
  let perListed = indexedCache.get(listed)
  if (!perListed) {
    perListed = new Map()
    indexedCache.set(listed, perListed)
  }
  const hit = perListed.get(cacheKey)
  if (hit) return hit
  const excluded = new Set(keys)
  const byFirstWord = new Map<string, { order: number; term: AvoidedTerm }[]>()
  let order = 0
  for (const term of listed) {
    if (excluded.has(term.term.toLowerCase())) continue
    const first = term.words[0]
    if (first === undefined) continue
    const bucket = byFirstWord.get(first)
    if (bucket) bucket.push({ order, term })
    else byFirstWord.set(first, [{ order, term }])
    order++
  }
  perListed.set(cacheKey, byFirstWord)
  return byFirstWord
}

function firstAvoidedMatch(
  words: readonly string[],
  byFirstWord: ReadonlyMap<string, readonly { order: number; term: AvoidedTerm }[]>,
): AvoidedTerm | undefined {
  let bestOrder = Infinity
  let avoided: AvoidedTerm | undefined
  for (let i = 0; i < words.length; i++) {
    const word = words[i]
    if (word === undefined) continue
    const candidates = byFirstWord.get(word)
    if (!candidates) continue
    for (const candidate of candidates) {
      if (candidate.order >= bestOrder) break
      if (runMatchesAt(words, i, candidate.term.words)) {
        bestOrder = candidate.order
        avoided = candidate.term
        break
      }
    }
  }
  return avoided
}

type Binding = Node | null | undefined

function bindingNames(node: Binding): Identifier[] {
  if (!node) return []
  if (node.type === 'Identifier') return [node]
  if (node.type === 'AssignmentPattern') return bindingNames(node.left)
  if (node.type === 'RestElement') return bindingNames(node.argument)
  if (node.type === 'ArrayPattern') return node.elements.flatMap(bindingNames)
  if (node.type === 'ObjectPattern') {
    return node.properties.flatMap((part) => bindingNames(part.type === 'Property' ? part.value : part))
  }
  return []
}

interface Keyed {
  key: Node
  computed?: boolean
}

const keyIdentifier = (node: Keyed): Identifier[] =>
  !node.computed && node.key.type === 'Identifier' ? [node.key] : []

interface Named {
  id?: Binding
}

interface WithParams {
  params: Node[]
}

export const glossaryTerms: Rule = {
  meta: {
    schema: [
      {
        type: 'object',
        properties: {
          glossary: { type: 'string' },
          unchecked: { type: 'object', additionalProperties: { type: 'string' } },
          heldAt: HELD_AT_SCHEMA,
        },
        additionalProperties: false,
      },
    ],
  },
  create(context) {
    const [options = {}] = context.options as [GlossaryTermsOptions?]
    const path = options.glossary ? resolve(context.cwd, options.glossary) : undefined
    const listed = path ? glossaryAt(path) : DEFAULT_AVOIDED_TERMS
    if (!listed) {
      return {
        Program(program: Program) {
          context.report({
            node: program,
            message:
              `\`etlo/glossary-terms\` finds no glossary at ${path}, so it checked nothing here: ` +
              "start oxlint from the repo's root, or name the file in the rule's `glossary` option.",
          })
        },
      }
    }
    const byFirstWord = indexedAvoidedTerms(listed, options.unchecked)
    const found: { name: Identifier; avoided: AvoidedTerm }[] = []
    const check = (names: Identifier[]) => {
      for (const name of names) {
        const avoided = firstAvoidedMatch(nameWords(name.name), byFirstWord)
        if (avoided) found.push({ name, avoided })
      }
    }
    const declared = (node: Named) => check(bindingNames(node.id))
    const fn = (node: Named & WithParams) => {
      declared(node)
      check(node.params.flatMap(bindingNames))
    }
    const keyed = (node: Keyed) => check(keyIdentifier(node))
    return {
      VariableDeclarator: declared,
      FunctionDeclaration: fn,
      FunctionExpression: fn,
      ArrowFunctionExpression: fn,
      ClassDeclaration: declared,
      ClassExpression: declared,
      TSTypeAliasDeclaration: declared,
      TSInterfaceDeclaration: declared,
      TSEnumDeclaration: declared,
      MethodDefinition: keyed,
      PropertyDefinition: keyed,
      TSPropertySignature: keyed,
      TSMethodSignature: keyed,
      ObjectExpression(node: ObjectExpression) {
        for (const part of node.properties) if (part.type === 'Property') keyed(part)
      },
      CatchClause(node: { param: Binding }) {
        check(bindingNames(node.param))
      },
      'Program:exit'(program: Program) {
        const held = heldEntry(context)
        if (held !== undefined && found.length === held) return
        if (held !== undefined && found.length < held) {
          const change = found.length > 0 ? `lower its entry to ${found.length}` : 'remove its entry'
          context.report({
            node: program,
            message:
              `This file has ${found.length} names that use an avoided glossary term, and ` +
              `\`etlo/glossary-terms\` in .oxlintrc.json holds it at ${held}. An entry only shrinks: ${change}.`,
          })
          return
        }
        const bound =
          held === undefined ? '' : ` This file is held at ${held} such names and has ${found.length}.`
        for (const { name, avoided } of found) {
          context.report({
            node: name,
            message:
              `\`${name.name}\` uses “${avoided.term}”, which glossary entry **${avoided.entry}** says to ` +
              `avoid (see tooling/oxlint-plugin/glossary-data.ts): use that entry's term, or name it for what it is.${bound}`,
          })
        }
      },
    }
  },
}
