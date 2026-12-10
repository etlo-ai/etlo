import { createHash } from 'node:crypto'
import { connectionFailed, errorMessage } from '@etlo/connector-sdk'
import type { LanguageModel } from 'ai'
import { z } from 'zod'
import { APP_SECRET_SCOPE, type SecretStore } from '../workspace/secrets.ts'
import type { WorkspaceSettings } from '../shared/types.ts'
import type { Workspace } from '../workspace/workspace.ts'
import type { SignInId } from '../shared/types.ts'
import { isSignInId, NoSignIns, SIGN_IN_IDS } from './sign-ins/manifest.ts'

export const AGENT_EFFORT = 'medium'

export interface AgentModelOption {
  id: string
  label: string
  createdAt?: string
}

const AGENT_PROVIDERS = {
  anthropic: {
    label: 'Anthropic',
    defaultModel: 'claude-opus-5-5',
    envVar: 'ANTHROPIC_API_KEY',
    models: [
      { id: 'claude-opus-5-5', label: 'Claude Opus 5.5' },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5' },
      { id: 'claude-fable-5-1', label: 'Claude Fable 5.1' },
    ],
  },
  openai: {
    label: 'OpenAI',
    defaultModel: 'gpt-6.1-sol',
    envVar: 'OPENAI_API_KEY',
    models: [
      { id: 'gpt-6.1-sol', label: 'GPT-6.1 Sol' },
      { id: 'gpt-6-sol', label: 'GPT-6 Sol' },
      { id: 'gpt-6-astra', label: 'GPT-6 Astra' },
      { id: 'gpt-6-luna', label: 'GPT-6 Luna' },
    ],
  },
} as const satisfies Record<
  string,
  { label: string; defaultModel: string; envVar: string; models: readonly AgentModelOption[] }
>

export type AgentProvider = keyof typeof AGENT_PROVIDERS

export function isAgentProvider(value: unknown): value is AgentProvider {
  return typeof value === 'string' && value in AGENT_PROVIDERS
}

export interface AgentCredential {
  type: 'apiKey'
  apiKey: string
}

async function providerModel(
  provider: AgentProvider,
  credential: AgentCredential,
  modelId: string,
): Promise<LanguageModel> {
  // Bun: `typeof fetch` includes `fetch.preconnect`, which the AI SDK's providers never call.
  const settings = { apiKey: credential.apiKey, fetch: modelFetch as typeof fetch }
  if (provider === 'openai') {
    const { createOpenAI } = await import('@ai-sdk/openai')
    return createOpenAI(settings)(modelId)
  }
  const { createAnthropic } = await import('@ai-sdk/anthropic')
  return createAnthropic(settings)(modelId)
}

// AI SDK: a model call is retried on an APICallError marked retryable, and its own list of connection errors
// leaves out some of Bun's, such as EPROTO.
async function modelFetch(input: Request | string | URL, init?: RequestInit) {
  try {
    return await fetch(input, init)
  } catch (error: unknown) {
    if (!connectionFailed(error)) throw error
    const { APICallError } = await import('ai')
    const url = input instanceof Request ? input.url : String(input)
    const message = `Cannot connect to API: ${errorMessage(error)}`
    throw new APICallError({ message, url, requestBodyValues: undefined, cause: error, isRetryable: true })
  }
}

const MODEL_LIST_TIMEOUT_MS = 10_000

async function getJson(url: string, headers: Record<string, string>, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS)
  const response = await fetch(url, {
    headers,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as { error?: { message?: string } } | null
    throw new Error(body?.error?.message ?? `HTTP ${response.status}`)
  }
  return response.json() as Promise<unknown>
}

async function anthropicModels(
  credential: AgentCredential,
  signal?: AbortSignal,
): Promise<AgentModelOption[]> {
  type Page = {
    data: { id: string; display_name?: string; created_at?: string }[]
    has_more?: boolean
    last_id?: string
  }
  const models: AgentModelOption[] = []
  let after: string | undefined
  for (let page = 0; page < 5; page++) {
    const url = `https://api.anthropic.com/v1/models?limit=1000${after ? `&after_id=${encodeURIComponent(after)}` : ''}`
    const body = (await getJson(
      url,
      { 'x-api-key': credential.apiKey, 'anthropic-version': '2023-06-01' },
      signal,
    )) as Page
    for (const model of body.data ?? []) {
      models.push({
        id: model.id,
        label: model.display_name || model.id,
        ...(model.created_at ? { createdAt: model.created_at } : {}),
      })
    }
    if (!body.has_more || !body.last_id) break
    after = body.last_id
  }
  return models
}

const OPENAI_EXCLUDED =
  /embedding|tts|whisper|transcribe|translate|diarize|dall-e|image|moderation|realtime|audio|live|search|deep-research|computer-use|instruct|davinci|babbage|^gpt-3\.5|^gpt-4($|-)|^chatgpt-/

function isOpenAIAgentModel(id: string) {
  return /^(gpt-|o\d)/.test(id) && !OPENAI_EXCLUDED.test(id)
}

const OPENAI_SNAPSHOT = /-(\d{4}-\d{2}-\d{2})$/

export function openaiModelLabel(id: string) {
  const snapshot = OPENAI_SNAPSHOT.exec(id)?.[1]
  const [family = id, ...rest] = id.replace(OPENAI_SNAPSHOT, '').split('-')
  const isGpt = family === 'gpt' && rest.length > 0
  const head = isGpt ? `GPT-${rest.shift()}` : family
  const words = rest.map((word) => word.charAt(0).toUpperCase() + word.slice(1))
  const name = [head, ...words].join(' ')
  return snapshot ? `${name} (${snapshot})` : name
}

async function openaiModels(credential: AgentCredential, signal?: AbortSignal): Promise<AgentModelOption[]> {
  type List = { data: { id: string; created?: number }[] }
  const body = (await getJson(
    'https://api.openai.com/v1/models',
    { authorization: `Bearer ${credential.apiKey}` },
    signal,
  )) as List
  const usable = (body.data ?? []).filter((model) => isOpenAIAgentModel(model.id))
  const ids = new Set(usable.map((model) => model.id))
  return usable
    .filter((model) => {
      const alias = model.id.replace(OPENAI_SNAPSHOT, '')
      return alias === model.id || !ids.has(alias)
    })
    .map((model) => ({
      id: model.id,
      label: openaiModelLabel(model.id),
      ...(model.created ? { createdAt: new Date(model.created * 1000).toISOString() } : {}),
    }))
}

const MODEL_LISTERS: Record<
  AgentProvider,
  (credential: AgentCredential, signal?: AbortSignal) => Promise<AgentModelOption[]>
> = {
  anthropic: anthropicModels,
  openai: openaiModels,
}

function newestFirst(models: AgentModelOption[]) {
  return models
    .map((model, index) => ({ model, index }))
    .sort((a, b) => {
      if (a.model.createdAt && b.model.createdAt) {
        return b.model.createdAt.localeCompare(a.model.createdAt) || a.index - b.index
      }
      if (a.model.createdAt || b.model.createdAt) return a.model.createdAt ? -1 : 1
      return a.index - b.index
    })
    .map(({ model }) => model)
}

export interface AgentModelList {
  provider: AgentProvider
  models: AgentModelOption[]
  source: 'provider' | 'cli' | 'default'
  error?: string
}

export function builtInModels(provider: AgentProvider): AgentModelList {
  return { provider, models: [...AGENT_PROVIDERS[provider].models], source: 'default' }
}

export interface SignInsOffered {
  models(id: SignInId): Promise<AgentModelList>
  provider(id: SignInId): AgentProvider
}

export class AgentModelCatalog {
  private readonly cache = new Map<string, { models: AgentModelOption[]; expires: number }>()

  constructor(private readonly ttlMs = 5 * 60_000) {}

  async list(
    provider: AgentProvider,
    credential: AgentCredential | null,
    signal?: AbortSignal,
  ): Promise<AgentModelList> {
    const fallback = builtInModels(provider)
    if (!credential) return fallback
    const key = `${provider}:${createHash('sha256').update(credential.apiKey).digest('hex')}`
    const cached = this.cache.get(key)
    if (cached && cached.expires > Date.now()) return { provider, models: cached.models, source: 'provider' }
    try {
      const models = newestFirst(await MODEL_LISTERS[provider](credential, signal))
      if (!models.length) return { ...fallback, error: 'The provider listed no models' }
      this.cache.set(key, { models, expires: Date.now() + this.ttlMs })
      return { provider, models, source: 'provider' }
    } catch (error) {
      this.cache.delete(key)
      return { ...fallback, error: error instanceof Error ? error.message : String(error) }
    }
  }
}

const secretName = (provider: AgentProvider) => `${provider}ApiKey`

async function agentApiKey(secrets: SecretStore, provider: AgentProvider) {
  return (
    (await secrets.get(APP_SECRET_SCOPE, secretName(provider))) ??
    process.env[AGENT_PROVIDERS[provider].envVar] ??
    null
  )
}

export async function agentCredential(
  secrets: SecretStore,
  provider: AgentProvider,
): Promise<AgentCredential | null> {
  const apiKey = await agentApiKey(secrets, provider)
  return apiKey ? { type: 'apiKey', apiKey } : null
}

async function setAgentApiKey(secrets: SecretStore, provider: AgentProvider, apiKey: string | null) {
  if (apiKey) await secrets.set(APP_SECRET_SCOPE, secretName(provider), apiKey)
  else await secrets.delete(APP_SECRET_SCOPE, secretName(provider))
}

const currentProvider = (settings: WorkspaceSettings): AgentProvider =>
  isAgentProvider(settings.agentProvider) ? settings.agentProvider : 'anthropic'

export type AgentRunsOn = 'apiKey' | SignInId

function savedRunsOn(settings: WorkspaceSettings, offered: SignInsOffered | undefined): AgentRunsOn {
  const signIn = settings.agentSignIn
  if (!offered || !isSignInId(signIn)) return 'apiKey'
  return signIn
}

function modelProvider(
  runsOn: AgentRunsOn,
  settings: WorkspaceSettings,
  offered: SignInsOffered | undefined,
) {
  if (runsOn === 'apiKey') return currentProvider(settings)
  if (!offered) throw new NoSignIns()
  return offered.provider(runsOn)
}

export async function agentRunsOn(workspace: Workspace, offered: SignInsOffered | undefined) {
  const settings = await workspace.settings()
  const runsOn = savedRunsOn(settings, offered)
  return { runsOn, provider: modelProvider(runsOn, settings, offered) }
}

export interface SavedModel {
  provider: AgentProvider
  model?: string
}

export async function agentTurnSettings(workspace: Workspace, offered: SignInsOffered | undefined) {
  const settings = await workspace.settings()
  const runsOn = savedRunsOn(settings, offered)
  const provider = modelProvider(runsOn, settings, offered)
  return { runsOn, provider, model: settings.agentModel }
}

function modelLabel(provider: AgentProvider, id: string) {
  const listed = AGENT_PROVIDERS[provider].models.find((model) => model.id === id)
  if (listed) return listed.label
  return provider === 'openai' ? openaiModelLabel(id) : id
}

export async function agentSettings(
  workspace: Workspace,
  secrets: SecretStore,
  offered: SignInsOffered | undefined,
) {
  const settings = await workspace.settings()
  const runsOn = savedRunsOn(settings, offered)
  const provider = modelProvider(runsOn, settings, offered)
  const cliList = await signInModelList(runsOn, offered)
  const providers = await Promise.all(
    (Object.keys(AGENT_PROVIDERS) as AgentProvider[]).map(async (id) => {
      const listed = id === provider ? cliList?.models : undefined
      const apiKey = await agentApiKey(secrets, id)
      return {
        id,
        label: AGENT_PROVIDERS[id].label,
        defaultModel: listed?.[0]?.id ?? AGENT_PROVIDERS[id].defaultModel,
        models: listed ?? builtInModels(id).models,
        hasApiKey: Boolean(apiKey),
      }
    }),
  )
  const current = providers.find((p) => p.id === provider)
  if (!current) throw new Error(`Unknown agent provider: ${provider}`)
  const model = settings.agentModel ?? current.defaultModel
  const listedLabel = cliList?.models.find((option) => option.id === model)?.label
  return {
    runsOn,
    provider,
    model,
    modelLabel: listedLabel ?? modelLabel(provider, model),
    effort: AGENT_EFFORT,
    hasApiKey: current.hasApiKey,
    providers,
  }
}

async function signInModelList(runsOn: AgentRunsOn, offered: SignInsOffered | undefined) {
  if (runsOn === 'apiKey' || !offered) return undefined
  return offered.models(runsOn)
}

export const agentSettingsInputSchema = z.object({
  runsOn: z.enum(['apiKey', ...SIGN_IN_IDS]).optional(),
  provider: z.string().optional(),
  model: z.string().optional(),
  apiKey: z.string().nullable().optional(),
})

export type AgentSettingsInput = z.infer<typeof agentSettingsInputSchema>

export async function updateAgentSettings(
  workspace: Workspace,
  secrets: SecretStore,
  input: AgentSettingsInput,
  offered: SignInsOffered | undefined,
) {
  const settings = await workspace.settings()
  if (input.provider !== undefined && !isAgentProvider(input.provider)) {
    throw new Error(`Unknown provider "${input.provider}"`)
  }
  if (input.runsOn !== undefined && input.runsOn !== 'apiKey' && !offered) throw new NoSignIns()
  const before = savedRunsOn(settings, offered)
  const runsOn = input.runsOn ?? before
  const next: WorkspaceSettings = {
    ...settings,
    agentProvider: input.provider ?? currentProvider(settings),
    agentSignIn: runsOn === 'apiKey' ? undefined : runsOn,
  }
  const modelChanged =
    runsOn !== before || modelProvider(runsOn, next, offered) !== modelProvider(before, settings, offered)
  next.agentModel = input.model?.trim() || (modelChanged ? undefined : settings.agentModel)
  await workspace.saveSettings(next)
  if (input.apiKey === undefined) return
  await setAgentApiKey(secrets, currentProvider(next), input.apiKey?.trim() || null)
}

export async function agentApiKeys(secrets: SecretStore) {
  const providers = Object.keys(AGENT_PROVIDERS) as AgentProvider[]
  const found = await Promise.all(providers.map((provider) => agentApiKey(secrets, provider)))
  const keys: Record<string, string> = {}
  providers.forEach((provider, index) => {
    const apiKey = found[index]
    if (apiKey) keys[provider] = apiKey
  })
  return keys
}

export async function languageModel(
  secrets: SecretStore,
  saved: SavedModel,
  apiKeys?: Record<string, string>,
) {
  const { provider } = saved
  const key = apiKeys !== undefined ? apiKeys[provider] : (await agentCredential(secrets, provider))?.apiKey
  if (!key) throw new Error(`Add an ${AGENT_PROVIDERS[provider].label} API key to use the agent`)
  return providerModel(
    provider,
    { type: 'apiKey', apiKey: key },
    saved.model ?? AGENT_PROVIDERS[provider].defaultModel,
  )
}
