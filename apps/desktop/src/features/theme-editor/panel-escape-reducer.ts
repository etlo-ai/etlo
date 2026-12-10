export interface EscapeCheck {
  key: string
  defaultPrevented: boolean
  takenByOverlay: boolean
  inPanel: boolean
  onBody: boolean
}

export function shouldEscapeCancel(check: EscapeCheck): boolean {
  if (check.key !== 'Escape' || check.defaultPrevented || check.takenByOverlay) return false
  return check.inPanel || check.onBody
}
