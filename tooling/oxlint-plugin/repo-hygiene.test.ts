import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { ENGINE_LAYER_ALLOWED } from './engine-layers.ts'
import { DEFAULT_AVOIDED_TERMS, avoidedTerms } from './glossary-terms.ts'

const REPO_ROOT = resolve(import.meta.dir, '../..')

function stripJsonComments(text: string) {
  let out = ''
  let inString = false
  let escaped = false
  let index = 0
  while (index < text.length) {
    const char = text[index]!
    const next = text[index + 1]
    if (inString) {
      out += char
      escaped = !escaped && char === '\\'
      if (!escaped && char === '"') inString = false
      index++
      continue
    }
    if (char === '"') {
      inString = true
      out += char
      index++
      continue
    }
    if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index++
      continue
    }
    out += char
    index++
  }
  return out
}

interface OxlintConfig {
  ignorePatterns?: string[]
  rules?: Record<string, unknown>
  overrides?: { files?: string[]; rules?: Record<string, unknown> }[]
}

function readOxlintConfig(): OxlintConfig {
  const raw = readFileSync(resolve(REPO_ROOT, '.oxlintrc.json'), 'utf8')
  return JSON.parse(stripJsonComments(raw)) as OxlintConfig
}

function heldAtPaths(config: OxlintConfig): string[] {
  const blocks = [config.rules, ...(config.overrides ?? []).map((item) => item.rules)]
  const paths: string[] = []
  for (const rules of blocks) {
    if (!rules) continue
    for (const value of Object.values(rules)) {
      if (!Array.isArray(value)) continue
      const options = value[1] as { heldAt?: Record<string, number> } | undefined
      if (!options?.heldAt) continue
      paths.push(...Object.keys(options.heldAt))
    }
  }
  return paths
}

function ruleMax(config: OxlintConfig, name: string) {
  const entry = config.rules?.[name]
  if (!Array.isArray(entry)) return undefined
  return (entry[1] as { max?: number } | undefined)?.max
}

function glossaryRuleOptions(config: OxlintConfig) {
  const entry = config.rules?.['etlo/glossary-terms']
  if (!Array.isArray(entry)) return undefined
  return entry[1] as { unchecked?: Record<string, string> } | undefined
}

describe('executable repo hygiene invariants', () => {
  test('every heldAt path in .oxlintrc.json exists on disk', () => {
    const missing = heldAtPaths(readOxlintConfig()).filter((path) => !existsSync(resolve(REPO_ROOT, path)))
    expect(missing).toEqual([])
  })

  test('every unchecked glossary term in .oxlintrc.json matches a real avoided term in the registry', () => {
    const unchecked = Object.keys(glossaryRuleOptions(readOxlintConfig())?.unchecked ?? {})
    const known = new Set(DEFAULT_AVOIDED_TERMS.map(({ term }) => term.toLowerCase()))
    const stale = unchecked.filter((term) => !known.has(term.toLowerCase()))
    expect(stale).toEqual([])
    const glossaryPath = resolve(REPO_ROOT, 'GLOSSARY.md')
    if (existsSync(glossaryPath)) {
      const fromDoc = avoidedTerms(readFileSync(glossaryPath, 'utf8')).map(({ entry, term }) => [entry, term])
      const fromCode = DEFAULT_AVOIDED_TERMS.map(({ entry, term }) => [entry, term])
      expect(fromCode).toEqual(fromDoc)
    }
  })

  test('.oxlintrc.json ignorePatterns and global size/complexity caps stay tightened', () => {
    const config = readOxlintConfig()
    expect(config.ignorePatterns).toEqual(['**/dist/**', '**/dist-electron/**', '**/release/**', '.etlo/**'])
    expect(ruleMax(config, 'etlo/max-file-tokens')).toBeLessThanOrEqual(5000)
    expect(ruleMax(config, 'etlo/max-complexity')).toBeLessThanOrEqual(10)
  })

  test('reducer no-restricted-globals override comes after features/** so determinism bans are not clobbered', () => {
    const overrides = readOxlintConfig().overrides ?? []
    const featuresIndex = overrides.findIndex(
      (item) => item.files?.includes('apps/desktop/src/features/**') && item.rules?.['no-restricted-globals'],
    )
    const reducerIndex = overrides.findIndex(
      (item) =>
        item.files?.includes('apps/desktop/src/**/*-reducer.ts') && item.rules?.['no-restricted-globals'],
    )
    expect(featuresIndex).toBeGreaterThanOrEqual(0)
    expect(reducerIndex).toBeGreaterThan(featuresIndex)
  })

  test('HTTP server handles only the explicit streaming allow-list outside the declarative route table', () => {
    const serverSource = readFileSync(resolve(REPO_ROOT, 'packages/engine/src/http/server.ts'), 'utf8')
    const cases = [...serverSource.matchAll(/case '([A-Z]+ \/api\/[^']+)':/g)].map((match) => match[1]!)
    expect(cases.sort()).toEqual(['GET /api/events', 'POST /api/chat'])
  })

  test('ADR files have unique 4-digit prefixes and valid cross-references when present', () => {
    const adrDir = resolve(REPO_ROOT, 'docs/adr')
    if (!existsSync(adrDir)) return
    const files = readdirSync(adrDir).filter((name) => name.endsWith('.md'))
    const malformed = files.filter((name) => !/^\d{4}-[a-z0-9-]+\.md$/.test(name))
    expect(malformed).toEqual([])
    const numbers = new Set(files.map((name) => name.slice(0, 4)))
    expect(numbers.size).toBe(files.length)
    const brokenRefs: string[] = []
    for (const file of files) {
      const text = readFileSync(resolve(adrDir, file), 'utf8')
      for (const match of text.matchAll(/\bADR (\d{4})\b/g)) {
        if (!numbers.has(match[1]!)) brokenRefs.push(`${file} -> ADR ${match[1]}`)
      }
    }
    expect(brokenRefs).toEqual([])
  })

  test('.oxlintrc.json has no dead .scratch overrides and no wildcard hooks/lib exemptions for no-component-state', () => {
    const raw = readFileSync(resolve(REPO_ROOT, '.oxlintrc.json'), 'utf8')
    expect(raw).not.toContain('.scratch/')
    const overrides = readOxlintConfig().overrides ?? []
    const badWildcards = overrides
      .filter((item) => item.rules?.['etlo/no-component-state'] === 'off')
      .flatMap((item) => item.files ?? [])
      .filter((pattern) => pattern === 'apps/desktop/src/hooks/**' || pattern === 'apps/desktop/src/lib/**')
    expect(badWildcards).toEqual([])
  })

  test('engine-layers oxlint rule stays in sync with packages/engine/src/layers.test.ts', () => {
    const layersSource = readFileSync(resolve(REPO_ROOT, 'packages/engine/src/layers.test.ts'), 'utf8')
    const match = /const ALLOWED: Record<string, string\[\]> = (\{[\s\S]*?\n\})/.exec(layersSource)
    expect(match).not.toBeNull()
    const json = (match?.[1] ?? '{}')
      .replaceAll("'", '"')
      .replaceAll(/^(\s*)([a-zA-Z0-9_-]+):/gm, '$1"$2":')
      .replaceAll(/,(\s*[}\]])/g, '$1')
    const parsed = JSON.parse(json) as Record<string, string[]>
    expect(ENGINE_LAYER_ALLOWED).toEqual(parsed)
  })
})
