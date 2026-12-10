import type {
  ModelCheck,
  ModelCheckChangeItem,
  ModelCheckChanges,
  ModelCheckDowngrade,
  ModelChecksSnapshot,
  ModelSidecar,
} from './model-checks.ts'

function checksOf(sidecar: ModelSidecar | undefined): readonly ModelCheck[] {
  if (!sidecar) return []
  switch (sidecar.kind) {
    case 'valid':
      return sidecar.checks
    case 'none':
    case 'unreadable':
      return []
  }
}

function sameList<T>(left: readonly T[], right: readonly T[]): boolean {
  if (left.length !== right.length) return false
  return left.every((value, index) => value === right[index])
}

function sameCheck(before: ModelCheck, after: ModelCheck): boolean {
  if (before.kind !== after.kind || before.onFail !== after.onFail) return false
  switch (before.kind) {
    case 'unique':
      return after.kind === 'unique' && sameList(before.columns, after.columns)
    case 'not_null':
      return after.kind === 'not_null' && sameList(before.columns, after.columns)
    case 'accepted_values':
      return (
        after.kind === 'accepted_values' &&
        before.column === after.column &&
        sameList(before.values, after.values)
      )
    case 'sql':
      return (
        after.kind === 'sql' &&
        before.sql.trim() === after.sql.trim() &&
        before.description === after.description
      )
  }
}

const listed = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' })

function checkSummary(check: ModelCheck): string {
  switch (check.kind) {
    case 'unique':
      return check.columns.length === 1
        ? `${check.columns[0]} is unique`
        : `${listed.format(check.columns)} are unique together`
    case 'not_null':
      return check.columns.length === 1
        ? `${check.columns[0]} is never empty`
        : `${listed.format(check.columns)} are never empty`
    case 'accepted_values':
      return `${check.column} is one of ${check.values.length} allowed values`
    case 'sql':
      return check.description ?? `${check.id} (SQL)`
  }
}

function itemOf(model: string, check: ModelCheck): ModelCheckChangeItem {
  return { model, id: check.id, kind: check.kind, onFail: check.onFail, summary: checkSummary(check) }
}

function compareModel(
  model: string,
  beforeChecks: readonly ModelCheck[],
  afterChecks: readonly ModelCheck[],
  out: ModelCheckChanges,
) {
  const beforeById = new Map(beforeChecks.map((check) => [check.id, check]))
  const afterById = new Map(afterChecks.map((check) => [check.id, check]))

  for (const check of afterChecks) {
    const earlier = beforeById.get(check.id)
    if (!earlier) {
      out.added.push(itemOf(model, check))
      continue
    }
    if (earlier.onFail === 'block' && check.onFail === 'warn') {
      const downgrade: ModelCheckDowngrade = {
        model,
        id: check.id,
        kind: check.kind,
        summary: checkSummary(check),
        from: 'block',
        to: 'warn',
      }
      out.downgraded.push(downgrade)
      continue
    }
    if (!sameCheck(earlier, check)) out.edited.push(itemOf(model, check))
  }

  for (const check of beforeChecks) {
    if (!afterById.has(check.id)) out.removed.push(itemOf(model, check))
  }
}

export function diffModelChecks(
  before: readonly ModelChecksSnapshot[],
  after: readonly ModelChecksSnapshot[],
): ModelCheckChanges {
  const beforeByModel = new Map(before.map((entry) => [entry.model, entry.sidecar]))
  const afterByModel = new Map(after.map((entry) => [entry.model, entry.sidecar]))
  const models = [...new Set([...beforeByModel.keys(), ...afterByModel.keys()])].sort()
  const out: ModelCheckChanges = { added: [], removed: [], downgraded: [], edited: [] }

  for (const model of models) {
    compareModel(model, checksOf(beforeByModel.get(model)), checksOf(afterByModel.get(model)), out)
  }

  return out
}

export function hasModelCheckChanges(changes: ModelCheckChanges): boolean {
  return (
    changes.added.length > 0 ||
    changes.removed.length > 0 ||
    changes.downgraded.length > 0 ||
    changes.edited.length > 0
  )
}
