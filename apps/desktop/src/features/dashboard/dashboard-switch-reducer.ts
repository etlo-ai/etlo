import type { Exec } from '~/lib/effect-store'

export type DashboardSwitchState =
  | { kind: 'idle' }
  | { kind: 'settled'; shownId: string; skeletonImmediate: boolean }
  | { kind: 'switching'; shownId: string; pendingId: string }

export type DashboardSwitchEvent =
  | { type: 'dashboard-opened'; id: string; fromId: string | null; ready: boolean }
  | { type: 'dashboard-left' }
  | { type: 'target-ready'; id: string }
  | { type: 'wait-ran-out'; id: string }

export type DashboardSwitchEffect = { type: 'wait-for-target'; id: string } | { type: 'cancel-wait' }

function settle(
  state: DashboardSwitchState,
  shownId: string,
  skeletonImmediate: boolean,
  exec: Exec<DashboardSwitchEffect>,
): DashboardSwitchState {
  if (state.kind === 'switching') exec({ type: 'cancel-wait' })
  return { kind: 'settled', shownId, skeletonImmediate }
}

function keepSkeletonImmediate(state: DashboardSwitchState, id: string, fromId: string | null) {
  return fromId === id && state.kind === 'settled' && state.shownId === id && state.skeletonImmediate
}

function onDashboardOpened(
  state: DashboardSwitchState,
  id: string,
  fromId: string | null,
  ready: boolean,
  exec: Exec<DashboardSwitchEffect>,
): DashboardSwitchState {
  const heldId = fromId === null ? null : state.kind === 'switching' ? state.shownId : fromId
  if (heldId === null || id === heldId) {
    return settle(state, id, keepSkeletonImmediate(state, id, fromId), exec)
  }
  if (ready) return settle(state, id, false, exec)
  if (state.kind === 'switching' && state.pendingId === id) return state
  exec({ type: 'wait-for-target', id })
  return { kind: 'switching', shownId: heldId, pendingId: id }
}

function onPendingFinished(
  state: DashboardSwitchState,
  id: string,
  skeletonImmediate: boolean,
  exec: Exec<DashboardSwitchEffect>,
): DashboardSwitchState {
  if (state.kind !== 'switching' || state.pendingId !== id) return state
  return settle(state, id, skeletonImmediate, exec)
}

export function dashboardSwitchReducer(
  state: DashboardSwitchState,
  event: DashboardSwitchEvent,
  exec: Exec<DashboardSwitchEffect>,
): DashboardSwitchState {
  switch (event.type) {
    case 'dashboard-opened':
      return onDashboardOpened(state, event.id, event.fromId, event.ready, exec)
    case 'dashboard-left':
      if (state.kind === 'switching') exec({ type: 'cancel-wait' })
      return { kind: 'idle' }
    case 'target-ready':
      return onPendingFinished(state, event.id, false, exec)
    case 'wait-ran-out':
      return onPendingFinished(state, event.id, true, exec)
  }
}

export interface DashboardSwitchShown {
  shownId: string
  switching: boolean
  skeletonImmediate: boolean
}

export function dashboardSwitchShown(
  state: DashboardSwitchState,
  targetId: string,
  ready: boolean,
): DashboardSwitchShown {
  if (state.kind === 'switching' && state.pendingId === targetId) {
    if (targetId === state.shownId || ready) {
      return { shownId: targetId, switching: false, skeletonImmediate: false }
    }
    return { shownId: state.shownId, switching: true, skeletonImmediate: false }
  }
  return {
    shownId: targetId,
    switching: false,
    skeletonImmediate: state.kind === 'settled' && state.shownId === targetId && state.skeletonImmediate,
  }
}
