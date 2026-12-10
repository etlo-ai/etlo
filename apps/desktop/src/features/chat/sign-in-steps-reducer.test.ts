import { expect, test } from 'bun:test'
import {
  choiceBlocked,
  choiceStarting,
  initialSignInSteps,
  signInStepsReducer,
  signInUnderWay,
  startSignInSteps,
  type SignInStepsEffect,
  type SignInStepsEvent,
} from '~/features/chat/sign-in-steps-reducer'
import { createEffectStore } from '~/lib/effect-store'
import type { AgentSetup, SignInId, SignInStatus } from '~/lib/engine'
import { reducerTester } from '~/lib/reducer-tester'

function steps(...events: SignInStepsEvent[]) {
  return reducerTester(signInStepsReducer, initialSignInSteps).send(...events)
}

function shows(
  claude: SignInStatus,
  chatgpt: SignInStatus = { id: 'chatgpt', state: 'not_downloaded' },
): SignInStepsEvent {
  const setup: AgentSetup = { signIns: [claude, chatgpt] }
  return { type: 'setup-status-heard', setup }
}

function started(id: SignInId, justBegun: 'checking' | 'downloading' = 'checking'): SignInStepsEvent {
  const answer: SignInStatus =
    justBegun === 'checking' ? { id, state: justBegun } : { id, state: justBegun, received: 0, total: 1024 }
  return { type: 'sign-in-started', answer }
}

const signedIn: SignInStatus = { id: 'claude', state: 'signed_in', email: 'ada@example.com', plan: 'max' }

test("Use asks the engine to start that choice's sign-in, and changes nothing until the engine answers", () => {
  const signIn = steps({ type: 'choice-picked', id: 'claude' })
  expect(signIn.state()).toBe(initialSignInSteps)
  expect(signIn.effects()).toEqual([{ type: 'start-sign-in', id: 'claude' }])
  signIn.send({ type: 'choice-picked', id: 'chatgpt' })
  expect(signIn.effects()).toEqual([
    { type: 'start-sign-in', id: 'claude' },
    { type: 'start-sign-in', id: 'chatgpt' },
  ])
})

test('Use on an API key hands it to the surface, and starts no sign-in', () => {
  const signIn = steps({ type: 'choice-picked', id: 'apiKey' })
  expect(signIn.state()).toBe(initialSignInSteps)
  expect(signIn.effects()).toEqual([{ type: 'use-api-key' }])
})

test("the plan's button asks the engine to sign in with the plan, and changes nothing until the engine answers", () => {
  const signIn = steps({ type: 'plan-sign-in-picked', id: 'claude' })
  expect(signIn.state()).toBe(initialSignInSteps)
  expect(signIn.effects()).toEqual([{ type: 'start-plan-sign-in', id: 'claude' }])
  signIn.send(started('claude'))
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })
})

test("Use stays busy from the engine's answer until the settings are back, so it turns into Stop using without showing Use in between", () => {
  const signIn = steps(
    { type: 'choice-picked', id: 'claude' },
    started('claude'),
    shows({ id: 'claude', state: 'checking' }),
    shows({ id: 'claude', state: 'signing_in' }),
  )
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })
  expect(signIn.effects()).toEqual([{ type: 'start-sign-in', id: 'claude' }])

  signIn.send(shows(signedIn))
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude', fetch: 1 })
  expect(signIn.effects()).toEqual([
    { type: 'start-sign-in', id: 'claude' },
    { type: 'refetch-settings', fetch: 1 },
  ])

  signIn.send({ type: 'settings-came-back', fetch: 1 })
  expect(signIn.state().step).toBe('idle')
  expect(signIn.effects()).toEqual([
    { type: 'start-sign-in', id: 'claude' },
    { type: 'refetch-settings', fetch: 1 },
  ])
})

test("the engine's answer, heard from the cache before the start is reported, is the same sign-in under way and nothing new", () => {
  const answer = shows({ id: 'claude', state: 'checking' })
  const signIn = steps(answer)
  const running = signIn.state()
  expect(running).toMatchObject({ step: 'running', id: 'claude' })
  expect(signIn.send(started('claude')).state()).toBe(running)
  expect(signIn.effects()).toEqual([])
})

test("an answer already over, heard from the cache before the start is reported, still reads as that sign-in's end", () => {
  const signIn = steps(shows(signedIn), { type: 'sign-in-started', answer: signedIn })
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude', fetch: 1 })
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
  signIn.send({ type: 'settings-came-back', fetch: 1 })
  expect(signIn.state().step).toBe('idle')
})

test('an answer that failed at once keeps its choice busy until the settings are back, then offers Try again, and Try again asks for the sign-in anew', () => {
  const failed: SignInStatus = { id: 'chatgpt', state: 'failed', message: "Codex couldn't be downloaded" }
  const signIn = steps({ type: 'sign-in-started', answer: failed })
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'chatgpt', fetch: 1 })
  signIn.send({ type: 'settings-came-back', fetch: 1 }, { type: 'choice-picked', id: 'chatgpt' })
  expect(signIn.state().step).toBe('idle')
  expect(signIn.effects()).toEqual([
    { type: 'refetch-settings', fetch: 1 },
    { type: 'start-sign-in', id: 'chatgpt' },
  ])
})

test('a sign-in already running when the screen opens is busy, and its end fetches the settings again', () => {
  const signIn = steps(shows({ id: 'claude', state: 'downloading', received: 0, total: 1024 }))
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })
  signIn.send(shows(signedIn))
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude' })
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('a failed sign-in keeps its choice busy until the settings are back, then offers Try again', () => {
  const signIn = steps(
    started('claude', 'downloading'),
    shows({ id: 'claude', state: 'failed', message: "The Claude Code download didn't match its checksum" }),
  )
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude', fetch: 1 })
  signIn.send({ type: 'settings-came-back', fetch: 1 })
  expect(signIn.state().step).toBe('idle')
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('a cancelled sign-in keeps its choice busy until the settings are back, then offers Use again', () => {
  const signIn = steps(
    started('chatgpt'),
    shows({ id: 'claude', state: 'not_downloaded' }, { id: 'chatgpt', state: 'signing_in' }),
    shows({ id: 'claude', state: 'not_downloaded' }, { id: 'chatgpt', state: 'signed_out' }),
  )
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'chatgpt', fetch: 1 })
  signIn.send({ type: 'settings-came-back', fetch: 1 })
  expect(signIn.state().step).toBe('idle')
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('a sign-in the engine answered as already over fetches the settings again all the same', () => {
  const signIn = steps({ type: 'sign-in-started', answer: signedIn })
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude', fetch: 1 })
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('a sign-in started again while the settings are fetched waits for its own fetch, not the earlier one', () => {
  const signIn = steps(started('claude'), shows({ id: 'claude', state: 'signed_out' }))
  signIn.send(started('claude'))
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })

  signIn.send({ type: 'settings-came-back', fetch: 1 })
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })

  signIn.send(shows(signedIn), { type: 'settings-came-back', fetch: 1 })
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude', fetch: 2 })
  signIn.send({ type: 'settings-came-back', fetch: 2 })
  expect(signIn.state().step).toBe('idle')
  expect(signIn.effects()).toEqual([
    { type: 'refetch-settings', fetch: 1 },
    { type: 'refetch-settings', fetch: 2 },
  ])
})

test('a setup status heard again with what it showed before changes nothing and fetches nothing more', () => {
  const signingIn = shows({ id: 'claude', state: 'signing_in' })
  const signIn = steps(started('claude'), signingIn)
  const running = signIn.state()
  expect(signIn.send(signingIn).state()).toBe(running)
  const settling = signIn.send(shows(signedIn)).state()
  expect(signIn.send(shows(signedIn)).state()).toBe(settling)
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('a sign-in seen running while the settings are fetched is under way again', () => {
  const signIn = steps(
    shows({ id: 'claude', state: 'signing_in' }),
    shows({ id: 'claude', state: 'signed_out' }),
    shows({ id: 'claude', state: 'checking' }),
    { type: 'settings-came-back', fetch: 1 },
  )
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test("of two sign-ins running at once, the steps follow the one the setup status lists first, so Claude's end goes unread while ChatGPT's runs (a known gap)", () => {
  const signIn = steps(
    shows({ id: 'claude', state: 'signing_in' }),
    started('chatgpt'),
    shows({ id: 'claude', state: 'signing_in' }, { id: 'chatgpt', state: 'checking' }),
  )
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })
  signIn.send(shows(signedIn, { id: 'chatgpt', state: 'signing_in' }))
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'chatgpt' })
  expect(signIn.effects()).toEqual([])
})

test('refuses starting a second provider sign-in while one is running or settling, while still allowing API key', () => {
  const running = steps(started('claude'))
  running.send({ type: 'choice-picked', id: 'chatgpt' }, { type: 'plan-sign-in-picked', id: 'chatgpt' })
  expect(running.effects()).toEqual([])
  running.send({ type: 'choice-picked', id: 'apiKey' })
  expect(running.effects()).toEqual([{ type: 'use-api-key' }])

  const idle = { isPending: false, variables: undefined }
  const pendingClaude = { isPending: true, variables: 'claude' as const }
  expect(choiceBlocked('chatgpt', 'claude', [idle])).toBe(true)
  expect(choiceBlocked('chatgpt', undefined, [pendingClaude])).toBe(true)
  expect(choiceBlocked('apiKey', 'claude', [pendingClaude])).toBe(false)
  expect(choiceBlocked('chatgpt', undefined, [idle])).toBe(false)
})

test('a setup status with nothing running leaves a screen with no sign-in under way as it is', () => {
  expect(steps(shows(signedIn)).state()).toBe(initialSignInSteps)
  expect(steps({ type: 'setup-status-heard', setup: undefined }).state()).toBe(initialSignInSteps)
})

test('the sign-in under way is the one running or settling, and none once the settings are back', () => {
  const signIn = steps(started('claude'))
  expect(signInUnderWay(signIn.state())).toBe('claude')
  signIn.send(shows(signedIn))
  expect(signInUnderWay(signIn.state())).toBe('claude')
  signIn.send({ type: 'settings-came-back', fetch: 1 })
  expect(signInUnderWay(signIn.state())).toBeUndefined()
})

test("a choice is starting from the click to the engine's answer, while its own call is pending", () => {
  const pending = (variables: SignInId) => ({ isPending: true, variables })
  const idle = { isPending: false, variables: undefined }
  expect(choiceStarting('claude', undefined, [pending('claude'), idle])).toBe(true)
  expect(choiceStarting('claude', undefined, [idle, pending('claude')])).toBe(true)
  expect(choiceStarting('chatgpt', undefined, [pending('claude'), idle])).toBe(false)
  expect(choiceStarting('apiKey', undefined, [pending('claude'), pending('chatgpt')])).toBe(false)
})

test("a choice is starting from the engine's answer until its sign-in settles, once no call is pending", () => {
  const idle = { isPending: false, variables: undefined }
  expect(choiceStarting('claude', 'claude', [idle, idle])).toBe(true)
  expect(choiceStarting('chatgpt', 'claude', [idle, idle])).toBe(false)
  expect(choiceStarting('claude', undefined, [idle, idle])).toBe(false)
})

test("a call that has answered is no longer the choice's, even with the answer's id still on it", () => {
  const answered = { isPending: false, variables: 'claude' as const }
  expect(choiceStarting('claude', undefined, [answered])).toBe(false)
  expect(choiceStarting('claude', 'claude', [answered])).toBe(true)
})

test("a second sign-in answered while the first runs leaves the steps on the one the status heard with the answer chose, so the first's end is still read", () => {
  const failed: SignInStatus = { id: 'chatgpt', state: 'failed', message: "Codex couldn't be downloaded" }
  const signIn = steps(
    shows({ id: 'claude', state: 'signing_in' }),
    shows({ id: 'claude', state: 'signing_in' }, failed),
    { type: 'sign-in-started', answer: failed },
  )
  expect(signIn.state()).toMatchObject({ step: 'running', id: 'claude' })
  expect(signIn.effects()).toEqual([])
  signIn.send(shows(signedIn, failed))
  expect(signIn.state()).toMatchObject({ step: 'settling', id: 'claude', fetch: 1 })
  expect(signIn.effects()).toEqual([{ type: 'refetch-settings', fetch: 1 }])
})

test('starting sign-in steps declares setup status subscription and captures an already-running sign-in', () => {
  const effects: SignInStepsEffect[] = []
  const initial = startSignInSteps(
    { signIns: [{ id: 'claude', state: 'downloading', received: 0, total: 1024 }] },
    (effect) => effects.push(effect),
  )
  expect(initial).toMatchObject({ step: 'running', id: 'claude' })
  expect(effects).toEqual([{ type: 'hear-setup-status' }])
})

test('sign-in steps effect store subscribes to setup status on mount and cleans up on unmount', () => {
  let active = 0
  const store = createEffectStore(signInStepsReducer, (exec) => startSignInSteps(undefined, exec))
  const unmount = store.mount(() => ({
    'hear-setup-status': () => {
      active += 1
      return () => {
        active -= 1
      }
    },
    'use-api-key': () => undefined,
    'start-sign-in': () => undefined,
    'start-plan-sign-in': () => undefined,
    'refetch-settings': () => undefined,
  }))
  expect(active).toBe(1)
  unmount()
  expect(active).toBe(0)
})
