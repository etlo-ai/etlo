import { DISCONNECT_URL } from '../shared/remote-shell'

export { DISCONNECT_URL }

type RemoteNavigation = 'stay' | 'disconnect' | 'browser' | 'block'

export function remoteNavigation(target: string, origin: string): RemoteNavigation {
  if (target === DISCONNECT_URL) return 'disconnect'
  let url: URL
  try {
    url = new URL(target)
  } catch {
    return 'block'
  }
  if (url.origin === origin) return 'stay'
  if (url.protocol === 'https:') return 'browser'
  return 'block'
}

export interface RemoteWebPreferences {
  partition: string
  contextIsolation: true
  sandbox: true
  nodeIntegration: false
  preload?: never
}

export function remoteWebPreferences(url: string): RemoteWebPreferences {
  const { hostname, port } = new URL(url)
  const host = port ? `${hostname}-${port}` : hostname
  return {
    partition: `persist:remote-${host.replace(/[^a-z0-9.-]/gi, '-')}`,
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
  }
}
