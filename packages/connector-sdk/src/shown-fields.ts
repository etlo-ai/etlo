export interface ShowableField {
  key: string
  shownFor?: { key: string; value: string }
}

export function fieldShown<Field extends ShowableField>(
  fields: readonly Field[],
  choiceOf: (field: Field) => string,
): (field: Field) => boolean {
  const shown = (field: Field, seen: ReadonlySet<string>): boolean => {
    if (!field.shownFor) return true
    const { key, value } = field.shownFor
    const controller = fields.find((candidate) => candidate.key === key)
    if (!controller || seen.has(key)) return false
    return shown(controller, new Set([...seen, field.key])) && choiceOf(controller) === value
  }
  return (field) => shown(field, new Set())
}
