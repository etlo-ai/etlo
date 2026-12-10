import { selfIdentity } from './discovery'
import type { SidecarMode } from './engine-args'
import { lanAddresses, sharePort, shareUrls, type SharingRequest } from './sharing'
import type { TailscaleStatus } from './tailscale'

export function tailnetMode(self: TailscaleStatus['self']): SidecarMode {
  if (!self) {
    throw new Error(
      'Tailscale is not connected on this machine. Connect it and try again, or share on this network instead.',
    )
  }
  const port = sharePort()
  return {
    shared: true,
    scope: 'tailnet',
    host: self.ip,
    port,
    origins: shareUrls([self.dnsName, self.ip], port),
  }
}

export function lanMode(): SidecarMode {
  const port = sharePort()
  const names = lanAddresses()
  names.push(selfIdentity().host)
  return { shared: true, scope: 'lan', host: '0.0.0.0', port, origins: shareUrls(names, port) }
}

export function sharingRequest(value: unknown): SharingRequest {
  const { enabled, scope } = (value ?? {}) as Record<string, unknown>
  if (enabled !== true) return { enabled: false }
  if (scope === 'tailnet' || scope === 'lan') return { enabled: true, scope }
  return { enabled: true }
}
