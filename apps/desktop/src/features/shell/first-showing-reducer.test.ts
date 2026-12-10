import { expect, test } from 'bun:test'
import {
  entranceShows,
  firstLoadDone,
  firstShowingReducer,
  type FirstShowing,
  type FirstShowingEvent,
  type Readiness,
} from '~/features/shell/first-showing-reducer'

const ready = (workspaceReady: boolean, agentReady: boolean, dashboardReady = true): Readiness => ({
  workspaceReady,
  agentReady,
  dashboardReady,
})
const rendered = (
  workspaceReady: boolean,
  agentReady: boolean,
  dashboardReady = true,
): FirstShowingEvent => ({
  type: 'readiness-shown',
  ...ready(workspaceReady, agentReady, dashboardReady),
})
const agentWaitRanOut: FirstShowingEvent = { type: 'agent-wait-ran-out' }
const dashboardWaitRanOut: FirstShowingEvent = { type: 'dashboard-wait-ran-out' }
const entranceRan: FirstShowingEvent = { type: 'entrance-ran' }
const after = (events: FirstShowingEvent[]) => events.reduce(firstShowingReducer, 'loading')

test('the first load is done once the workspace, agent panel, and starting dashboard are ready', () => {
  expect(firstLoadDone(after([rendered(false, false, false)]), ready(false, false, false))).toBe(false)
  expect(firstLoadDone(after([rendered(true, false, true)]), ready(true, false, true))).toBe(false)
  expect(firstLoadDone(after([rendered(false, true, true)]), ready(false, true, true))).toBe(false)
  expect(firstLoadDone(after([rendered(true, true, false)]), ready(true, true, false))).toBe(false)
  expect(firstLoadDone(after([rendered(true, true, true)]), ready(true, true, true))).toBe(true)
})

test('a workspace that has waited long enough for the agent panel or dashboard shows without it', () => {
  expect(firstLoadDone(after([rendered(true, false), agentWaitRanOut]), ready(true, false))).toBe(true)
  expect(
    firstLoadDone(after([rendered(true, true, false), dashboardWaitRanOut]), ready(true, true, false)),
  ).toBe(true)
})

test('a first load that is done stays done when what it waited for lapses', () => {
  expect(firstLoadDone(after([rendered(true, true), rendered(true, false)]), ready(true, false))).toBe(true)
  expect(
    firstLoadDone(
      after([rendered(true, false), agentWaitRanOut, rendered(false, false)]),
      ready(false, false),
    ),
  ).toBe(true)
})

test('the first load is done in the render that shows both ready, before the reducer hears of it', () => {
  expect(firstLoadDone(after([rendered(true, false)]), ready(true, true))).toBe(true)
})

test('what the render reads is what the reducer decides once it hears', () => {
  const states: FirstShowing[] = ['loading', 'shown', 'entered']
  const flags = [false, true]
  for (const state of states) {
    for (const workspaceReady of flags) {
      for (const agentReady of flags) {
        for (const dashboardReady of flags) {
          const heard = firstShowingReducer(state, rendered(workspaceReady, agentReady, dashboardReady))
          expect(heard !== 'loading').toBe(
            firstLoadDone(state, ready(workspaceReady, agentReady, dashboardReady)),
          )
        }
      }
    }
  }
})

test('the entrance shows from the moment the first load is done and the boot screen has faded', () => {
  const done = after([rendered(true, true)])
  expect(entranceShows(done, ready(true, true), false)).toBe(false)
  expect(entranceShows(done, ready(true, true), true)).toBe(true)
  expect(entranceShows(after([]), ready(true, false), true)).toBe(false)
  expect(entranceShows(after([]), ready(true, true), true)).toBe(true)
})

test('an entrance that has run is over for good, also when the boot screen comes back and fades again', () => {
  const entered = after([rendered(true, true), entranceRan])
  expect(entranceShows(entered, ready(true, true), true)).toBe(false)
  expect(entranceShows(firstShowingReducer(entered, rendered(true, false)), ready(true, false), true)).toBe(
    false,
  )
  expect(firstLoadDone(entered, ready(false, false))).toBe(true)
})

test('an agent wait that runs out after the entrance does not bring the entrance back', () => {
  expect(after([rendered(true, true), entranceRan, agentWaitRanOut])).toBe('entered')
})
