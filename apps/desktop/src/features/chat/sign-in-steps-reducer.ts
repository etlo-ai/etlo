import { type AgentChoice, isRunning, runningSignIn } from '~/features/chat/agent-choices'
import type { Exec } from '~/lib/effect-store'
import type { AgentSetup, SignInId, SignInStatus } from '~/lib/engine'

export type SignInSteps = {
  fetchesAsked: number
} & ({ step: 'idle' } | { step: 'running'; id: SignInId } | { step: 'settling'; id: SignInId; fetch: number })

export type SignInStepsEvent =
  | { type: 'choice-picked'; id: AgentChoice['id'] }
  | { type: 'plan-sign-in-picked'; id: SignInId }
  | { type: 'sign-in-started'; answer: SignInStatus }
  | { type: 'setup-status-heard'; setup: AgentSetup | undefined }
  | { type: 'settings-came-back'; fetch: number }

export type SignInStepsEffect =
  | { type: 'hear-setup-status' }
  | { type: 'use-api-key' }
  | { type: 'start-sign-in'; id: SignInId }
  | { type: 'start-plan-sign-in'; id: SignInId }
  | { type: 'refetch-settings'; fetch: number }

export const initialSignInSteps: SignInSteps = { step: 'idle', fetchesAsked: 0 }

export function startSignInSteps(setup: AgentSetup | undefined, exec: Exec<SignInStepsEffect>): SignInSteps {
  exec({ type: 'hear-setup-status' })
  return signInStepsReducer(initialSignInSteps, { type: 'setup-status-heard', setup }, exec)
}

function pickChoice(state: SignInSteps, id: AgentChoice['id'], exec: Exec<SignInStepsEffect>) {
  if (id === 'apiKey') exec({ type: 'use-api-key' })
  else if (state.step === 'idle') exec({ type: 'start-sign-in', id })
  return state
}

export function signInStepsReducer(
  state: SignInSteps,
  event: SignInStepsEvent,
  exec: Exec<SignInStepsEffect>,
): SignInSteps {
  switch (event.type) {
    case 'choice-picked':
      return pickChoice(state, event.id, exec)
    case 'plan-sign-in-picked':
      if (state.step === 'idle') exec({ type: 'start-plan-sign-in', id: event.id })
      return state
    case 'sign-in-started':
      // React Query: the mutation's own onSuccess, which caches the answer, runs before mutate's, which reports it.
      if (state.step === 'running') return state
      if (isRunning(event.answer)) return running(state, event.answer.id)
      return settle(state, event.answer.id, exec)
    case 'setup-status-heard': {
      const id = runningSignIn(event.setup)
      if (id) return running(state, id)
      if (state.step !== 'running') return state
      return settle(state, state.id, exec)
    }
    case 'settings-came-back':
      if (state.step !== 'settling' || event.fetch !== state.fetch) return state
      return { step: 'idle', fetchesAsked: state.fetchesAsked }
  }
}

function running(state: SignInSteps, id: SignInId): SignInSteps {
  if (state.step === 'running' && state.id === id) return state
  return { step: 'running', id, fetchesAsked: state.fetchesAsked }
}

function settle(state: SignInSteps, id: SignInId, exec: Exec<SignInStepsEffect>): SignInSteps {
  const fetch = state.fetchesAsked + 1
  exec({ type: 'refetch-settings', fetch })
  return { step: 'settling', id, fetch, fetchesAsked: fetch }
}

export const signInUnderWay = (state: SignInSteps) => (state.step === 'idle' ? undefined : state.id)

export interface StartCall {
  isPending: boolean
  variables: SignInId | undefined
}

export const choiceStarting = (
  id: AgentChoice['id'],
  underWay: SignInId | undefined,
  startCalls: readonly StartCall[],
) => underWay === id || startCalls.some((call) => call.isPending && call.variables === id)

export const choiceBlocked = (
  id: AgentChoice['id'],
  underWay: SignInId | undefined,
  startCalls: readonly StartCall[],
) => id !== 'apiKey' && (underWay !== undefined || startCalls.some((call) => call.isPending))
