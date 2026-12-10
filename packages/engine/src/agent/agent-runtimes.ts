import type { Engine } from '../engine.ts'
import type { Logger } from '../shared/log.ts'
import type { AgentRuntime } from './agent-turn.ts'
import type { LanguageModelSource } from './model-runtime.ts'
import type { AgentProvider, AgentRunsOn } from './providers.ts'
import type { ProviderSignIns } from './sign-ins/provider-sign-ins.ts'

interface TurnSettings {
  runsOn: AgentRunsOn
  provider: AgentProvider
  model?: string
}

export interface AgentRuntimesOptions {
  engine: Engine
  settings: () => Promise<TurnSettings>
  languageModel: LanguageModelSource
  apiKeys: () => Promise<Record<string, string>>
  signIns?: ProviderSignIns
  log: Logger
}

export class AgentRuntimes {
  constructor(private readonly options: AgentRuntimesOptions) {}

  async forTurn(): Promise<AgentRuntime> {
    const { runsOn, provider, model } = await this.options.settings()
    const signIns = this.options.signIns
    if (runsOn === 'apiKey' || !signIns) {
      const apiKeys = await this.options.apiKeys()
      const languageModel = await this.options.languageModel({ provider, model }, apiKeys)
      const { engine, log } = this.options
      const { ModelRuntime } = await import('./model-runtime.ts')
      return new ModelRuntime({ engine, model: languageModel, apiKeys, log })
    }
    return signIns.runtimeFor(runsOn, model)
  }
}
