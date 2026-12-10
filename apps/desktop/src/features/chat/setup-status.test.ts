import { afterEach, expect, test } from 'bun:test'
import { QueryClient } from '@tanstack/react-query'
import { cacheSignInAnswer, hearSetupStatus } from '~/features/chat/setup-status'
import { initialSignInSteps, signInStepsReducer } from '~/features/chat/sign-in-steps-reducer'
import type { AgentSetup, SignInStatus } from '~/lib/engine'
import { queryKeys } from '~/lib/query-keys'
import { reducerTester } from '~/lib/reducer-tester'

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
})

const running: AgentSetup = { signIns: [{ id: 'claude', state: 'signing_in' }] }
const signedIn: SignInStatus = { id: 'claude', state: 'signed_in', email: 'ada@example.com', plan: 'max' }
const over: AgentSetup = { signIns: [signedIn] }

function listening(cached: AgentSetup | undefined) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } })
  cleanups.push(() => queryClient.clear())
  queryClient.setQueryData(queryKeys.agentSetup, cached)
  const heard: (AgentSetup | undefined)[] = []
  cleanups.push(hearSetupStatus(queryClient, (setup) => heard.push(setup)))
  return { queryClient, heard }
}

test('the status the cache holds is heard on starting to listen: a run that ended just before is not missed', () => {
  expect(listening(over).heard).toEqual([over])
  expect(listening(undefined).heard).toEqual([undefined])
})

test('a status that lands in the cache afterwards is heard as it lands', () => {
  const { queryClient, heard } = listening(running)
  queryClient.setQueryData(queryKeys.agentSetup, over)
  expect(heard).toEqual([running, over])
})

test("an answer already over reads as that sign-in's end, though the cache hears it before the start is reported", () => {
  const { queryClient } = listening({ signIns: [{ id: 'claude', state: 'not_downloaded' }] })
  const steps = reducerTester(signInStepsReducer, initialSignInSteps)
  cleanups.push(hearSetupStatus(queryClient, (setup) => steps.send({ type: 'setup-status-heard', setup })))
  cacheSignInAnswer(queryClient, signedIn)
  expect(steps.state()).toBe(initialSignInSteps)
  steps.send({ type: 'sign-in-started', answer: signedIn })
  expect(steps.state()).toMatchObject({ step: 'settling', id: 'claude' })
  expect(steps.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('an answer already over marks the settings stale in the cache, so a start whose surface never hears the answer still shows what the agent runs on', () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  queryClient.setQueryData(queryKeys.settings, { runsOn: 'apiKey' })
  cacheSignInAnswer(queryClient, signedIn)
  expect(queryClient.getQueryState(queryKeys.settings)?.isInvalidated).toBe(true)
})

test("an answer still running leaves the settings as they are, since the engine switches only at the sign-in's end", () => {
  const queryClient = new QueryClient()
  cleanups.push(() => queryClient.clear())
  queryClient.setQueryData(queryKeys.settings, { runsOn: 'apiKey' })
  cacheSignInAnswer(queryClient, { id: 'claude', state: 'checking' })
  expect(queryClient.getQueryState(queryKeys.settings)?.isInvalidated).toBe(false)
})
