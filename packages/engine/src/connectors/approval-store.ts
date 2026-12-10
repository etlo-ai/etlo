import { hostNames, type HostRule } from '@etlo/connector-sdk'
import type { SecretStore } from '../workspace/secrets.ts'

export type HostKeys = Record<string, string>

export interface ApprovedPost {
  stream: string
  path: string
}

export interface BrowserApprovals {
  scriptHosts: string[]
  posts: ApprovedPost[]
}

export const NO_APPROVALS: BrowserApprovals = { scriptHosts: [], posts: [] }

export const approves = (posts: ApprovedPost[], stream: string, path: string) =>
  posts.some((post) => post.stream === stream && post.path === path)

export const joinedApprovals = (before: BrowserApprovals, now: BrowserApprovals): BrowserApprovals => ({
  scriptHosts: [...new Set([...before.scriptHosts, ...now.scriptHosts])],
  posts: [...before.posts, ...now.posts.filter((post) => !approves(before.posts, post.stream, post.path))],
})

export function keysForHosts(keys: HostKeys, hosts: HostRule[]) {
  const names = hostNames(hosts)
  return Object.fromEntries(Object.entries(keys).filter(([name]) => names.includes(name)))
}

const HOSTS_KEY = '_hosts'
const APPROVALS_KEY = '_browser'
const HOST_KEYS_KEY = '_hostKeys'

export async function readBoundHosts(store: SecretStore, scope: string): Promise<string[] | null> {
  const saved = await store.get(scope, HOSTS_KEY)
  if (saved === null) return null
  return JSON.parse(saved) as string[]
}

export function writeBoundHosts(store: SecretStore, scope: string, hosts: string[]) {
  return store.set(scope, HOSTS_KEY, JSON.stringify(hosts))
}

export async function bindOrFindUnboundHosts(store: SecretStore, scope: string, hosts: string[]) {
  const bound = await readBoundHosts(store, scope)
  if (bound === null) {
    await writeBoundHosts(store, scope, hosts)
    return []
  }
  return hosts.filter((host) => !bound.includes(host))
}

export async function readHostKeys(store: SecretStore, scope: string): Promise<HostKeys> {
  const saved = await store.get(scope, HOST_KEYS_KEY)
  return saved === null ? {} : (JSON.parse(saved) as HostKeys)
}

export async function writeHostKeys(store: SecretStore, scope: string, keys: HostKeys) {
  if (Object.keys(keys).length === 0) await store.delete(scope, HOST_KEYS_KEY).catch(() => {})
  else await store.set(scope, HOST_KEYS_KEY, JSON.stringify(keys))
}

export async function readBrowserApprovals(store: SecretStore, scope: string): Promise<BrowserApprovals> {
  const saved = await store.get(scope, APPROVALS_KEY)
  if (saved === null) return NO_APPROVALS
  return { ...NO_APPROVALS, ...(JSON.parse(saved) as Partial<BrowserApprovals>) }
}

export async function writeBrowserApprovals(store: SecretStore, scope: string, approved: BrowserApprovals) {
  const none = approved.scriptHosts.length === 0 && approved.posts.length === 0
  if (none) await store.delete(scope, APPROVALS_KEY).catch(() => {})
  else await store.set(scope, APPROVALS_KEY, JSON.stringify(approved))
}

export async function deleteStoredApprovals(store: SecretStore, scope: string) {
  await store.delete(scope, HOSTS_KEY).catch(() => {})
  await store.delete(scope, APPROVALS_KEY).catch(() => {})
  await store.delete(scope, HOST_KEYS_KEY).catch(() => {})
}
