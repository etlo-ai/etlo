export const COMMUNITY_PREFIX = 'connectors'
export const HANDLES_PREFIX = 'handles'

export function communityHandleKey(handle: string): string {
  return `${HANDLES_PREFIX}/${handle}.json`
}

export function communityKeys(id: string) {
  const folder = `${COMMUNITY_PREFIX}/${id}`
  const versions = `${folder}/versions/`
  return {
    index: `${COMMUNITY_PREFIX}/index.json`,
    spec: `${folder}/connector.json`,
    record: `${folder}/community.json`,
    tables: `${folder}/tables.json`,
    versions,
    specAt: (version: string) => `${versions}${version}/connector.json`,
  }
}

export function baseUrlOf(url: string) {
  return url.replace(/\/$/, '')
}

export function versionParts(version: string) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])] as const
}

export function versionIsNewer(candidate: string, held: string) {
  const a = versionParts(candidate)
  const b = versionParts(held)
  if (!a || !b) return false
  if (a[0] !== b[0]) return a[0] > b[0]
  if (a[1] !== b[1]) return a[1] > b[1]
  return a[2] > b[2]
}
