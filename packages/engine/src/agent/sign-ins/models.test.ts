import { afterEach, describe, expect, test } from 'bun:test'
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { SignInId } from '../../shared/types.ts'
import { CliModelCatalog } from './models.ts'
import type { CliRun, ProviderCli } from './sign-ins.ts'

const dirs: string[] = []
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

function stubCli(onList: () => Promise<{ id: string; label: string }[]>): Record<SignInId, ProviderCli> {
  const cli = {
    provider: 'anthropic',
    listModels: onList,
  } as unknown as ProviderCli
  return { claude: cli, chatgpt: cli }
}

describe('CliModelCatalog disk persistence', () => {
  test('persists listed models across restarts and invalidates when executable mtime changes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'etlo-models-cache-'))
    dirs.push(dir)
    const executable = join(dir, 'claude')
    const cachePath = join(dir, 'models-cache.json')
    await writeFile(executable, '#!/bin/sh\n', 'utf8')
    const t1 = new Date('2026-01-01T00:00:00Z')
    await utimes(executable, t1, t1)

    const run = { executable, cwd: dir, env: {}, timeoutMs: 1000 } as CliRun
    let calls = 0
    const clis = stubCli(async () => {
      calls++
      return [{ id: `claude-v${calls}`, label: `Claude v${calls}` }]
    })

    const first = new CliModelCatalog({ clis, cachePath, ttlMs: 60_000 })
    const res1 = await first.list('claude', run)
    expect(res1.models[0]?.id).toBe('claude-v1')
    expect(calls).toBe(1)

    await first['persistToDisk']()

    const restarted = new CliModelCatalog({ clis, cachePath, ttlMs: 60_000 })
    const res2 = await restarted.list('claude', run)
    expect(res2.models[0]?.id).toBe('claude-v1')
    expect(calls).toBe(1)

    const t2 = new Date('2026-02-01T00:00:00Z')
    await utimes(executable, t2, t2)
    const res3 = await restarted.list('claude', run)
    expect(res3.models[0]?.id).toBe('claude-v2')
    expect(calls).toBe(2)
  })
})
