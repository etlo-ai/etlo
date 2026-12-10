import type { AgentSettings, AgentSetup, SignInId, SignInStatus } from '~/lib/engine'

type ChoiceId = AgentSettings['runsOn']

type ChoiceProgress =
  | { kind: 'idle' }
  | { kind: 'downloading'; percent: number; text: string }
  | { kind: 'checking'; text: string }
  | { kind: 'signing_in'; text: string; link?: string }
  | { kind: 'ready'; text: string; brief: string }
  | { kind: 'without_plan'; why: string; action: string; note?: string }
  | { kind: 'signed_out' }
  | { kind: 'failed'; message: string }

export interface AgentChoice {
  id: ChoiceId
  label: string
  plans?: string
  progress: ChoiceProgress
  busy: boolean
  inUse: boolean
}

interface SignInDisplay {
  label: string
  plan: string
  plans: string
  cli: string
  logo: string
  sharedWithTerminal: boolean
}

export const SIGN_INS: Record<SignInId, SignInDisplay> = {
  claude: {
    label: 'Claude',
    plan: 'Claude',
    plans: 'Claude Pro or above',
    cli: 'Claude Code',
    logo: 'claude',
    sharedWithTerminal: true,
  },
  chatgpt: {
    label: 'ChatGPT',
    plan: 'ChatGPT',
    plans: 'ChatGPT Plus or above',
    cli: 'Codex',
    logo: 'openai',
    sharedWithTerminal: false,
  },
}

const RUNNING = new Set<SignInStatus['state']>(['downloading', 'checking', 'signing_in'])

export const isRunning = (status: SignInStatus) => RUNNING.has(status.state)

const megabytes = (bytes: number) => Math.round(bytes / (1024 * 1024))

// Claude Code: reports the plan in lowercase ("max"), and so does Codex.
const planLabel = (plan: string) => plan.charAt(0).toUpperCase() + plan.slice(1)

function briefSignedIn(plan: string | null) {
  return plan ? `Signed in (${planLabel(plan)})` : 'Signed in'
}

function signedInText(email: string | null, plan: string | null) {
  if (!email) return 'Signed in'
  return plan ? `Signed in as ${email} (${planLabel(plan)})` : `Signed in as ${email}`
}

function withoutPlan(id: SignInId, why: string): ChoiceProgress {
  const action = 'Sign in with my plan'
  const { cli, sharedWithTerminal } = SIGN_INS[id]
  if (!sharedWithTerminal) return { kind: 'without_plan', why, action }
  const note = `This also changes the ${cli} sign-in your terminal uses: they share it.`
  return { kind: 'without_plan', why, action, note }
}

function progressOf(status: SignInStatus, inUse: boolean): ChoiceProgress {
  switch (status.state) {
    case 'not_downloaded':
    case 'downloaded':
      return { kind: 'idle' }
    case 'downloading': {
      const percent = status.total > 0 ? Math.floor((status.received / status.total) * 100) : 0
      const text = `Downloading… ${megabytes(status.received)} of ${megabytes(status.total)} MB`
      return { kind: 'downloading', percent, text }
    }
    case 'checking':
      return { kind: 'checking', text: 'Checking your sign-in…' }
    case 'signing_in': {
      const text = 'Waiting for you to sign in…'
      return status.link ? { kind: 'signing_in', text, link: status.link } : { kind: 'signing_in', text }
    }
    case 'signed_in':
      return {
        kind: 'ready',
        text: signedInText(status.email, status.plan),
        brief: briefSignedIn(status.plan),
      }
    case 'signed_in_without_plan':
      return withoutPlan(status.id, status.why)
    case 'signed_out':
      return inUse ? { kind: 'signed_out' } : { kind: 'idle' }
    case 'failed':
      return { kind: 'failed', message: status.message }
    default:
      return { kind: 'idle' }
  }
}

export function agentChoices(setup: AgentSetup | undefined, runsOn?: ChoiceId): AgentChoice[] {
  const order = Object.keys(SIGN_INS)
  const listed = (setup?.signIns ?? []).toSorted((a, b) => order.indexOf(a.id) - order.indexOf(b.id))
  const signIns = listed.map((status) => ({
    id: status.id,
    label: SIGN_INS[status.id].label,
    plans: SIGN_INS[status.id].plans,
    progress: progressOf(status, status.id === runsOn),
    busy: isRunning(status),
    inUse: status.id === runsOn,
  }))
  const apiKey: AgentChoice = {
    id: 'apiKey',
    label: 'API key',
    progress: { kind: 'idle' },
    busy: false,
    inUse: runsOn === 'apiKey',
  }
  return [...signIns, apiKey]
}

export function agentReady(
  settings: Pick<AgentSettings, 'runsOn' | 'hasApiKey'> | undefined,
  setup: AgentSetup | undefined,
) {
  if (!settings) return undefined
  if (settings.runsOn === 'apiKey') return settings.hasApiKey
  if (!setup) return undefined
  const status = setup.signIns.find((signIn) => signIn.id === settings.runsOn)
  return status?.state === 'signed_in'
}

function setupRunning(setup: AgentSetup | undefined) {
  return setup?.signIns.some(isRunning) ?? false
}

export function runningSignIn(setup: AgentSetup | undefined) {
  return setup?.signIns.find(isRunning)?.id
}

export function withStatus(setup: AgentSetup | undefined, status: SignInStatus) {
  if (!setup) return setup
  return { ...setup, signIns: setup.signIns.map((signIn) => (signIn.id === status.id ? status : signIn)) }
}

export function setupPollInterval(setup: AgentSetup | undefined) {
  return setupRunning(setup) ? 1000 : false
}
