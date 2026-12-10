import type { HostRule, ConnectorSpec, SessionLimits, StreamScripts } from '@etlo/connector-sdk'

export type LaunchTarget =
  | { kind: 'builtin'; id: string }
  | { kind: 'declarative'; spec: ConnectorSpec; scripts: StreamScripts }

export type NetworkAccess = 'private' | 'public'

export type FileAccess = 'process' | 'uploads'

export interface GuardRules {
  allowPrivateNetwork: boolean
  networkAccess: NetworkAccess
}

export interface SessionStart {
  config: Record<string, unknown>
  secrets: Record<string, string>
  hosts: HostRule[]
  hostKeys: Record<string, string>
  guard: GuardRules
  fileAccess: FileAccess
  limits: SessionLimits
}
