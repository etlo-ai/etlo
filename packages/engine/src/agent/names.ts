export function namesOrNone(names: string[]) {
  return names.length > 0 ? names.join(', ') : 'none yet'
}
