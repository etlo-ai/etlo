export type FirstShowing = 'loading' | 'shown' | 'entered'

export interface Readiness {
  workspaceReady: boolean
  agentReady: boolean
  dashboardReady: boolean
}

export type FirstShowingEvent =
  | ({ type: 'readiness-shown' } & Readiness)
  | { type: 'agent-wait-ran-out' }
  | { type: 'dashboard-wait-ran-out' }
  | { type: 'entrance-ran' }

export function firstShowingReducer(state: FirstShowing, event: FirstShowingEvent): FirstShowing {
  switch (event.type) {
    case 'readiness-shown':
      if (state !== 'loading') return state
      return firstLoadDone(state, event) ? 'shown' : 'loading'
    case 'agent-wait-ran-out':
    case 'dashboard-wait-ran-out':
      return state === 'loading' ? 'shown' : state
    case 'entrance-ran':
      return 'entered'
  }
}

export const firstLoadDone = (
  state: FirstShowing,
  { workspaceReady, agentReady, dashboardReady }: Readiness,
) => state !== 'loading' || (workspaceReady && agentReady && dashboardReady)

export const entranceShows = (state: FirstShowing, readiness: Readiness, bootGone: boolean) =>
  firstLoadDone(state, readiness) && bootGone && state !== 'entered'
