import { describe, expect, test } from 'bun:test'
import type { AgentSetup } from '~/lib/engine'
import { agentChoices, agentReady, runningSignIn, setupPollInterval, withStatus } from './agent-choices'

const MB = 1024 * 1024

const local = (
  claude: AgentSetup['signIns'][number],
  chatgpt?: AgentSetup['signIns'][number],
): AgentSetup => ({
  signIns: [claude, chatgpt ?? { id: 'chatgpt', state: 'not_downloaded' }],
})

describe('agentChoices', () => {
  test('a local engine offers Claude, ChatGPT and an API key, each sign-in with the plans it needs', () => {
    const choices = agentChoices(local({ id: 'claude', state: 'not_downloaded' }))
    expect(choices.map((choice) => [choice.id, choice.label, choice.plans])).toEqual([
      ['claude', 'Claude', 'Claude Pro or above'],
      ['chatgpt', 'ChatGPT', 'ChatGPT Plus or above'],
      ['apiKey', 'API key', undefined],
    ])
    expect(choices.every((choice) => choice.progress.kind === 'idle')).toBe(true)
  })

  test('a served engine, or one whose setup is unknown, offers only the API key', () => {
    expect(agentChoices({ signIns: [] }).map((choice) => choice.id)).toEqual(['apiKey'])
    expect(agentChoices(undefined).map((choice) => choice.id)).toEqual(['apiKey'])
  })

  test('a sign-in this engine does not list is left out', () => {
    const setup: AgentSetup = { signIns: [{ id: 'chatgpt', state: 'not_downloaded' }] }
    expect(agentChoices(setup).map((choice) => choice.id)).toEqual(['chatgpt', 'apiKey'])
  })

  test('a download in progress shows how far it is, and the choice waits for it', () => {
    const [claude] = agentChoices(
      local({ id: 'claude', state: 'downloading', received: 69 * MB, total: 276 * MB }),
    )
    expect(claude?.busy).toBe(true)
    expect(claude?.progress).toEqual({ kind: 'downloading', percent: 25, text: 'Downloading… 69 of 276 MB' })
  })

  test('a failed download shows why, and the choice is offered again', () => {
    const message = "The Claude Code download didn't match the checksum this version of Etlo expects"
    const [claude] = agentChoices(local({ id: 'claude', state: 'failed', message }))
    expect(claude?.busy).toBe(false)
    expect(claude?.progress).toEqual({ kind: 'failed', message })
  })

  test('a downloaded sign-in shows nothing about it: it is set up or it is not', () => {
    const [, chatgpt] = agentChoices(
      local(
        { id: 'claude', state: 'not_downloaded' },
        { id: 'chatgpt', state: 'downloaded', version: '0.159.2' },
      ),
    )
    expect(chatgpt?.progress).toEqual({ kind: 'idle' })
  })

  test('a sign-in state from an engine of another version reads as idle, so the choice offers Use again', () => {
    const updating = { id: 'claude', state: 'updating' } as unknown as AgentSetup['signIns'][number]
    const [claude] = agentChoices(local(updating), 'claude')
    expect(claude?.busy).toBe(false)
    expect(claude?.progress).toEqual({ kind: 'idle' })
  })
})

describe('agentChoices while signing in', () => {
  test('a waiting sign-in offers its link and Cancel, and the choice waits for it', () => {
    const link = 'https://claude.com/cai/oauth/authorize?code=true&state=abc'
    const [claude] = agentChoices(local({ id: 'claude', state: 'signing_in', link }))
    expect(claude?.busy).toBe(true)
    expect(claude?.progress).toEqual({
      kind: 'signing_in',
      text: 'Waiting for you to sign in…',
      link,
    })
  })

  test('before the CLI prints its link, the sign-in waits without one', () => {
    const [claude] = agentChoices(local({ id: 'claude', state: 'signing_in' }))
    expect(claude?.progress).toEqual({
      kind: 'signing_in',
      text: 'Waiting for you to sign in…',
    })
  })

  test('a plan sign-in shows who is signed in and on which plan', () => {
    const [claude, chatgpt] = agentChoices(
      local(
        { id: 'claude', state: 'signed_in', email: 'ada@example.com', plan: 'max' },
        { id: 'chatgpt', state: 'signed_in', email: null, plan: null },
      ),
    )
    expect(claude?.progress).toEqual({
      kind: 'ready',
      text: 'Signed in as ada@example.com (Max)',
      brief: 'Signed in (Max)',
    })
    expect(chatgpt?.progress).toEqual({ kind: 'ready', text: 'Signed in', brief: 'Signed in' })
  })

  test('a sign-in without a plan says why and offers to sign in with the plan; for Claude, that the terminal shares it', () => {
    const why = 'Claude Code is signed in with an API key (ANTHROPIC_API_KEY), not a Claude plan.'
    const codexWhy = 'Codex is signed in with an API key, not a ChatGPT plan.'
    const [claude, chatgpt] = agentChoices(
      local(
        { id: 'claude', state: 'signed_in_without_plan', why },
        { id: 'chatgpt', state: 'signed_in_without_plan', why: codexWhy },
      ),
    )
    expect(claude?.busy).toBe(false)
    expect(claude?.progress).toEqual({
      kind: 'without_plan',
      why,
      action: 'Sign in with my plan',
      note: 'This also changes the Claude Code sign-in your terminal uses: they share it.',
    })
    expect(chatgpt?.progress).toEqual({ kind: 'without_plan', why: codexWhy, action: 'Sign in with my plan' })
  })

  test('the sign-in the agent runs on is marked in use, and marked signed out when it is', () => {
    const setup = local({ id: 'claude', state: 'signed_out' })
    const choices = agentChoices(setup, 'claude')
    expect(choices.map((choice) => [choice.id, choice.inUse])).toEqual([
      ['claude', true],
      ['chatgpt', false],
      ['apiKey', false],
    ])
    expect(choices[0]?.progress).toEqual({ kind: 'signed_out' })
    expect(agentChoices(setup)[0]?.progress).toEqual({ kind: 'idle' })
    expect(agentChoices(setup, 'apiKey').map((choice) => choice.inUse)).toEqual([false, false, true])
  })
})

describe('agentReady', () => {
  const settings = (runsOn: 'apiKey' | 'claude' | 'chatgpt', hasApiKey: boolean) => ({ runsOn, hasApiKey })

  test('an API key runs the agent once it is saved', () => {
    expect(agentReady(settings('apiKey', true), undefined)).toBe(true)
    expect(agentReady(settings('apiKey', false), undefined)).toBe(false)
  })

  test('a sign-in runs the agent only while it is signed in with a plan', () => {
    const signedIn = local({ id: 'claude', state: 'signed_in', email: 'ada@example.com', plan: 'pro' })
    expect(agentReady(settings('claude', false), signedIn)).toBe(true)
    const withoutPlan = local({ id: 'claude', state: 'signed_in_without_plan', why: 'an API key' })
    expect(agentReady(settings('claude', true), withoutPlan)).toBe(false)
    expect(agentReady(settings('chatgpt', false), signedIn)).toBe(false)
  })

  test('is unknown until the settings, and for a sign-in its setup, have loaded', () => {
    expect(agentReady(undefined, undefined)).toBeUndefined()
    expect(agentReady(settings('claude', false), undefined)).toBeUndefined()
  })
})

describe('setupPollInterval', () => {
  test('polls while a download or a login runs, and not otherwise', () => {
    const downloading = local({ id: 'claude', state: 'downloading', received: 0, total: 276 * MB })
    expect(setupPollInterval(downloading)).toBe(1000)
    expect(setupPollInterval(local({ id: 'claude', state: 'signing_in' }))).toBe(1000)
    expect(setupPollInterval(local({ id: 'claude', state: 'downloaded', version: '2.1.312' }))).toBe(false)
    expect(setupPollInterval(local({ id: 'claude', state: 'signed_out' }))).toBe(false)
    expect(setupPollInterval(undefined)).toBe(false)
  })
})

describe('the setup a sign-in just started', () => {
  test("the engine's answer replaces that sign-in's status and leaves the others", () => {
    const setup = local({ id: 'claude', state: 'downloaded', version: '2.1.312' })
    const started = withStatus(setup, { id: 'claude', state: 'checking' })
    expect(started?.signIns).toEqual([
      { id: 'claude', state: 'checking' },
      { id: 'chatgpt', state: 'not_downloaded' },
    ])
    expect(runningSignIn(started)).toBe('claude')
  })

  test('nothing runs once the setup is done, or before it is known', () => {
    expect(runningSignIn(local({ id: 'claude', state: 'signed_out' }))).toBeUndefined()
    expect(withStatus(undefined, { id: 'claude', state: 'checking' })).toBeUndefined()
  })
})
