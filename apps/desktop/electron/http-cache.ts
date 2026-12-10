import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface HttpCacheClearing {
  marker: string
  clear: () => Promise<void>
}

export type HttpCacheOutcome = 'cleared' | 'already-cleared'

export async function clearHttpCacheOnce({ marker, clear }: HttpCacheClearing): Promise<HttpCacheOutcome> {
  if (existsSync(marker)) return 'already-cleared'
  await clear()
  writeFileSync(marker, `${new Date().toISOString()}\n`)
  return 'cleared'
}

// Electron: a `persist:` partition keeps its own HTTP cache, in a folder of its name under Partitions.
export function remotePartitions(userData: string): string[] {
  const kept = join(userData, 'Partitions')
  if (!existsSync(kept)) return []
  return readdirSync(kept)
    .filter((name) => name.startsWith('remote-'))
    .sort()
    .map((name) => `persist:${name}`)
}
