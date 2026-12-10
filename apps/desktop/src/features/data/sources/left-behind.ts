import type { LeftBehind } from '~/lib/engine'

export interface LeftBehindToast {
  title: string
  description: string
  statements: string[]
}

function leftBehindToast(title: string, left: LeftBehind[]): LeftBehindToast | null {
  if (left.length === 0) return null
  const statements = left.flatMap((leftover) =>
    leftover.kind === 'statement' ? [`${leftover.statement};`] : [],
  )
  const unchecked = left.flatMap((leftover) => (leftover.kind === 'unchecked' ? [leftover.what] : []))
  const toRun = statements.length > 0 ? [`Run this there to drop it: ${statements.join(' ')}`] : []
  return {
    title,
    description: [...toRun, ...unchecked].join(' '),
    statements,
  }
}

export const deletionLeftToast = (name: string, left: LeftBehind[]) =>
  leftBehindToast(`Deleted ${name}, but Etlo couldn't drop all it made in its database`, left)

export type SettingsSavedToast = { kind: 'saved'; title: string } | ({ kind: 'left' } & LeftBehindToast)

export function settingsSavedToast(name: string, left: LeftBehind[]): SettingsSavedToast {
  const told = leftBehindToast(
    `Saved the settings of ${name}, but Etlo couldn't drop all it made in the database it read before`,
    left,
  )
  if (told) return { kind: 'left', ...told }
  return { kind: 'saved', title: `Saved the settings of ${name}. They apply from the next sync.` }
}
