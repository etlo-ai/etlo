export const TRUST_SCREEN_ATTRIBUTE = 'data-trust-screen'

export type TrustScreenKind =
  | 'confirm-host'
  | 'accept-host-key'
  | 'approve-requests'
  | 'sign-in'
  | 'setup'
  | 'accept-invitation'
  | 'members'
  | 'mcp-server'
  | 'agent-api-key'
  | 'delete-confirmation'

export interface BeyondColors {
  backdrop: boolean
  css: boolean
}

export function beyondColors(trustScreenShown: boolean): BeyondColors {
  return { backdrop: !trustScreenShown, css: !trustScreenShown }
}

let activeTrustScreens = 0
const listeners = new Set<(shown: boolean) => void>()

export function enterTrustScreen(): () => void {
  activeTrustScreens += 1
  if (activeTrustScreens === 1) {
    for (const listener of listeners) listener(true)
  }
  let released = false
  return () => {
    if (released) return
    released = true
    activeTrustScreens = Math.max(0, activeTrustScreens - 1)
    if (activeTrustScreens === 0) {
      for (const listener of listeners) listener(false)
    }
  }
}

export function watchTrustScreens(listener: (shown: boolean) => void): () => void {
  listeners.add(listener)
  listener(activeTrustScreens > 0)
  return () => {
    listeners.delete(listener)
  }
}
