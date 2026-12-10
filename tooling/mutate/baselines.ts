import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { Mutant, MutantKind } from './ast.ts'

export interface IgnoredMutantEntry {
  file: string
  kind: MutantKind
  original: string
  replacement: string
  lineText: string
  reason: string
}

export interface MutationBaselines {
  scores: Record<string, number>
  ignored: IgnoredMutantEntry[]
}

export interface IgnoredMutantMatch {
  mutant: Mutant
  reason: string
}

const CRITICAL_MUTANT_KINDS: ReadonlySet<MutantKind> = new Set<MutantKind>([
  'security-bypass-call',
  'security-no-redact',
  'sql-durability',
  'sql-boundary',
])

export interface FileChangedSummary extends FileScoreSummary {
  survivors: readonly Mutant[]
}

export interface ChangedGateEvaluation {
  passed: boolean
  criticalSurvivors: Mutant[]
  ratchet: RatchetEvaluation
}

interface RatchetRegression {
  file: string
  floorPct: number
  actualPct: number
}

interface RatchetImprovement {
  file: string
  floorPct: number
  actualPct: number
  suggestedFloorPct: number
}

export interface RatchetEvaluation {
  passed: boolean
  regressions: RatchetRegression[]
  improvements: RatchetImprovement[]
}

const DEFAULT_BASELINES_PATH = resolve(import.meta.dir, 'baselines.json')

const VALID_KINDS = new Set<MutantKind>([
  'boundary',
  'equality',
  'logical',
  'arithmetic',
  'bitwise',
  'if-false',
  'if-true',
  'negate-remove',
  'return-bool',
  'array-quantifier',
  'security-no-redact',
  'security-bypass-call',
  'ternary-true',
  'ternary-false',
  'sql-durability',
  'sql-boundary',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isMutantKind(value: unknown): value is MutantKind {
  return typeof value === 'string' && VALID_KINDS.has(value as MutantKind)
}

function parseScoreMap(raw: unknown): Record<string, number> {
  if (!isRecord(raw)) {
    throw new Error('baselines.json must contain a "scores" object mapping file paths to 0-100 floors.')
  }
  const scores: Record<string, number> = {}
  for (const [file, value] of Object.entries(raw)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 100) {
      throw new Error(`Invalid baseline score for "${file}": expected a number between 0 and 100.`)
    }
    scores[file] = value
  }
  return scores
}

function requireNonEmptyString(entry: Record<string, unknown>, field: string, index: number): string {
  const value = entry[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`Invalid ignored mutant entry #${index + 1}: "${field}" must be a non-empty string.`)
  }
  return value
}

function parseIgnoredEntry(item: unknown, index: number): IgnoredMutantEntry {
  if (!isRecord(item)) {
    throw new Error(`Invalid ignored mutant entry #${index + 1}: expected an object.`)
  }
  const kind = item.kind
  if (!isMutantKind(kind)) {
    throw new Error(`Invalid ignored mutant entry #${index + 1}: unknown mutant kind "${String(kind)}".`)
  }
  const reason = item.reason
  if (typeof reason !== 'string' || reason.trim().length < 5) {
    throw new Error(
      `Invalid ignored mutant entry #${index + 1}: provide a concrete "reason" explaining why the mutant is equivalent.`,
    )
  }
  return {
    file: requireNonEmptyString(item, 'file', index),
    kind,
    original: requireNonEmptyString(item, 'original', index),
    replacement: requireNonEmptyString(item, 'replacement', index),
    lineText: requireNonEmptyString(item, 'lineText', index),
    reason: reason.trim(),
  }
}

export function parseBaselines(raw: unknown): MutationBaselines {
  if (!isRecord(raw)) {
    throw new Error('baselines.json must be a JSON object with "scores" and "ignored".')
  }
  const scores = parseScoreMap(raw.scores)
  if (!Array.isArray(raw.ignored)) {
    throw new Error('baselines.json must contain an "ignored" array.')
  }
  const ignored = raw.ignored.map((item, index) => parseIgnoredEntry(item, index))
  return { scores, ignored }
}

export function loadBaselines(path: string = DEFAULT_BASELINES_PATH): MutationBaselines {
  const text = readFileSync(path, 'utf8')
  return parseBaselines(JSON.parse(text))
}

function matchesIgnoredRule(mutant: Mutant, rule: IgnoredMutantEntry): boolean {
  return (
    mutant.file === rule.file &&
    mutant.kind === rule.kind &&
    mutant.original === rule.original &&
    mutant.replacement === rule.replacement &&
    mutant.lineText === rule.lineText
  )
}

export function filterIgnoredMutants(
  mutants: readonly Mutant[],
  rules: readonly IgnoredMutantEntry[],
): { active: Mutant[]; ignored: IgnoredMutantMatch[] } {
  const active: Mutant[] = []
  const ignored: IgnoredMutantMatch[] = []
  for (const mutant of mutants) {
    const matched = rules.find((rule) => matchesIgnoredRule(mutant, rule))
    if (matched) ignored.push({ mutant, reason: matched.reason })
    else active.push(mutant)
  }
  return { active, ignored }
}

export interface FileScoreSummary {
  file: string
  scorePct: number
}

export function evaluateChangedGate(
  summaries: readonly FileChangedSummary[],
  baselines: MutationBaselines,
): ChangedGateEvaluation {
  const criticalSurvivors: Mutant[] = []
  for (const summary of summaries) {
    for (const survivor of summary.survivors) {
      if (CRITICAL_MUTANT_KINDS.has(survivor.kind)) criticalSurvivors.push(survivor)
    }
  }
  const ratchet = evaluateRatchet(summaries, baselines)
  return {
    passed: criticalSurvivors.length === 0 && ratchet.passed,
    criticalSurvivors,
    ratchet,
  }
}

export function evaluateRatchet(
  summaries: readonly FileScoreSummary[],
  baselines: MutationBaselines,
  tightenMarginPct = 2,
): RatchetEvaluation {
  const regressions: RatchetRegression[] = []
  const improvements: RatchetImprovement[] = []

  for (const summary of summaries) {
    const floorPct = baselines.scores[summary.file]
    if (floorPct === undefined) continue
    if (summary.scorePct < floorPct) {
      regressions.push({ file: summary.file, floorPct, actualPct: summary.scorePct })
      continue
    }
    const improvedEnough =
      summary.scorePct >= floorPct + tightenMarginPct || (summary.scorePct === 100 && floorPct < 100)
    if (improvedEnough) {
      improvements.push({
        file: summary.file,
        floorPct,
        actualPct: summary.scorePct,
        suggestedFloorPct: Math.floor(summary.scorePct),
      })
    }
  }

  return { passed: regressions.length === 0, regressions, improvements }
}
