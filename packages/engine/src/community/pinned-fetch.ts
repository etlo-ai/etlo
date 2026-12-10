import { normalizeHost } from '@etlo/connector-sdk'
import { publicFetch } from '../shared/net.ts'

export interface PinnedFetchOptions {
  baseUrl: string
  relation: string
  allowPrivateNetwork: boolean
}

export function pinnedFetch(options: PinnedFetchOptions) {
  const host = normalizeHost(new URL(options.baseUrl).hostname)
  const checkHost = (hostname: string) => {
    if (normalizeHost(hostname) === host) return
    throw new Error(
      `The community is ${options.relation} ${host} only; a redirect to ${hostname} was refused`,
    )
  }
  const fetch = async (input: string, init: RequestInit) => {
    const { response } = await publicFetch(input, init, {
      checkHost,
      allowPrivateNetwork: options.allowPrivateNetwork,
    })
    return response
  }
  return { host, fetch }
}
