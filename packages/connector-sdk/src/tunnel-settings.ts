import type { ConfigField, DialAddress } from './connector.ts'

export const CONNECT_KEY = 'connect'

export const THROUGH_A_TUNNEL = 'ssh-tunnel'

export const SSH_SIGN_IN_KEY = 'sshSignIn'

export const SSH_PASSPHRASE_KEY = 'sshPassphrase'

export const SSH_PASSWORD_KEY = 'sshPassword'

export const SSH_DEFAULT_PORT = 22

export const SSH_SIGN_IN_METHODS = ['key-file', 'agent', 'password'] as const

export type SshSignInMethod = (typeof SSH_SIGN_IN_METHODS)[number]

export const BASTION_HOST = `{{ config.sshHost }}:{{ config.sshPort ? config.sshPort : ${SSH_DEFAULT_PORT} }}`

const tunnelled = { key: CONNECT_KEY, value: THROUGH_A_TUNNEL }

export const TUNNEL_FIELDS: ConfigField[] = [
  {
    key: CONNECT_KEY,
    label: 'Connect',
    type: 'choice',
    choices: [
      { value: 'direct', label: 'Directly', description: 'Straight from this computer.' },
      {
        value: THROUGH_A_TUNNEL,
        label: 'Through an SSH tunnel',
        description: 'Over SSH, through a bastion. No port opens on this computer.',
      },
    ],
  },
  {
    key: 'sshHost',
    label: 'Bastion host',
    type: 'string',
    required: true,
    placeholder: 'bastion.example.com',
    shownFor: tunnelled,
  },
  {
    key: 'sshPort',
    label: 'Bastion port',
    type: 'number',
    placeholder: String(SSH_DEFAULT_PORT),
    shownFor: tunnelled,
  },
  { key: 'sshUser', label: 'Bastion user', type: 'string', required: true, shownFor: tunnelled },
  {
    key: SSH_SIGN_IN_KEY,
    label: 'Sign in to the bastion with',
    type: 'choice',
    shownFor: tunnelled,
    choices: [
      {
        value: 'key-file',
        label: 'A key file',
        description: 'An OpenSSH private key, such as ~/.ssh/id_ed25519.',
      },
      {
        value: 'agent',
        label: 'The SSH agent',
        description: 'The key never leaves the agent.',
      },
      { value: 'password', label: 'A password' },
    ],
  },
  {
    key: 'sshKeyFile',
    label: 'Key file',
    type: 'path',
    required: true,
    placeholder: '~/.ssh/id_ed25519',
    shownFor: { key: SSH_SIGN_IN_KEY, value: 'key-file' },
  },
  {
    key: SSH_PASSPHRASE_KEY,
    label: 'Key passphrase',
    type: 'secret',
    description: 'Empty for a key without one.',
    shownFor: { key: SSH_SIGN_IN_KEY, value: 'key-file' },
  },
  {
    key: 'sshAgentSocket',
    label: 'Agent socket',
    type: 'path',
    description:
      'Empty for the agent in SSH_AUTH_SOCK. For 1Password: ' +
      '~/Library/Group Containers/2BUA8C4S2C.com.1password/t/agent.sock',
    shownFor: { key: SSH_SIGN_IN_KEY, value: 'agent' },
  },
  {
    key: SSH_PASSWORD_KEY,
    label: 'Bastion password',
    type: 'secret',
    required: true,
    shownFor: { key: SSH_SIGN_IN_KEY, value: 'password' },
  },
]

export type SshSignIn =
  | { method: 'key-file'; keyFile: string }
  | { method: 'agent'; socket: string | null }
  | { method: 'password' }

export interface Tunnel {
  bastion: DialAddress
  user: string
  signIn: SshSignIn
}

export type DialRoute = { kind: 'direct' } | { kind: 'tunnel'; tunnel: Tunnel }

export const throughATunnel = (config: Record<string, unknown>) => config[CONNECT_KEY] === THROUGH_A_TUNNEL

const text = (value: unknown) =>
  typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''

function needed(config: Record<string, unknown>, key: string, label: string) {
  const value = text(config[key])
  if (!value) throw new Error(`An SSH tunnel needs the ${label}`)
  return value
}

function signInOf(config: Record<string, unknown>): SshSignIn {
  const method = text(config[SSH_SIGN_IN_KEY]) || SSH_SIGN_IN_METHODS[0]
  if (method === 'key-file') return { method, keyFile: needed(config, 'sshKeyFile', 'key file') }
  if (method === 'agent') return { method, socket: text(config.sshAgentSocket) || null }
  if (method === 'password') return { method }
  throw new Error(
    `The bastion has no sign-in "${method}": pick ${SSH_SIGN_IN_METHODS.slice(0, -1).join(', ')} or password`,
  )
}

function bastionPort(config: Record<string, unknown>) {
  const given = text(config.sshPort)
  const port = given ? Number(given) : SSH_DEFAULT_PORT
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error(
      `Bastion port ${given} isn't a port number: enter one from 1 to 65535, or leave it empty for ${SSH_DEFAULT_PORT}`,
    )
  }
  return port
}

export function dialRouteOf(config: Record<string, unknown>): DialRoute {
  if (!throughATunnel(config)) return { kind: 'direct' }
  const bastion = { host: needed(config, 'sshHost', 'bastion host'), port: bastionPort(config) }
  return {
    kind: 'tunnel',
    tunnel: { bastion, user: needed(config, 'sshUser', 'bastion user'), signIn: signInOf(config) },
  }
}
