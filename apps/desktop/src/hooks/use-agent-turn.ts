import { useStore } from '~/lib/effect-store'
import { createStore } from '~/lib/store'

export interface AgentTurn {
  by: { id: string; name: string }
}

const agentTurnStore = createStore<AgentTurn | null, { set: (next: AgentTurn | null) => void }>(
  null,
  (_read, publish) => ({ set: publish }),
  (before, after) => before?.by.id === after?.by.id,
)

export function setAgentTurn(next: AgentTurn | null) {
  agentTurnStore.set(next)
}

export function useAgentTurn() {
  return useStore(agentTurnStore)
}
