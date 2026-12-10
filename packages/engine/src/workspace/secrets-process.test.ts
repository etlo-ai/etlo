import { describe, expect, test } from 'bun:test'
import { DuckDBInstance } from '@duckdb/node-api'
import { randomBytes } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { encryptedFileSecrets, parseSecretsKey } from './secrets.ts'

describe('engine process', () => {
  const main = join(import.meta.dir, '..', 'startup', 'main.ts')

  async function withProcessDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
    const dir = await mkdtemp(join(tmpdir(), 'etlo-secrets-'))
    try {
      return await run(dir)
    } finally {
      if (!process.env.ETLO_TEST_RUN_FOLDER) await rm(dir, { recursive: true, force: true })
    }
  }

  function spawnEngine(args: string[], env: Record<string, string> = {}) {
    return Bun.spawn([process.execPath, main, '--port', '0', '--exit-with-parent', ...args], {
      stdin: 'pipe',
      stdout: 'pipe',
      stderr: 'pipe',
      env: { ...process.env, ...env },
    })
  }

  async function ready(child: ReturnType<typeof spawnEngine>) {
    const reader = child.stdout.getReader()
    let text = ''
    while (!text.includes('\n')) {
      const { value, done } = await reader.read()
      if (done) throw new Error(`engine exited: ${await new Response(child.stderr).text()}`)
      text += new TextDecoder().decode(value)
    }
    reader.releaseLock()
    const line = text.split('\n')[0]!
    expect(line).toStartWith('ETLO_READY ')
    return JSON.parse(line.slice('ETLO_READY '.length)) as { url: string; token: string }
  }

  async function withSpawned(
    argsFor: (dir: string) => string[],
    run: (dir: string, child: ReturnType<typeof spawnEngine>) => Promise<void>,
    env: Record<string, string> = {},
  ) {
    return withProcessDir(async (dir) => {
      const child = spawnEngine(argsFor(dir), env)
      try {
        await run(dir, child)
      } finally {
        child.kill()
        await child.exited.catch(() => {})
      }
    })
  }

  test.concurrent(
    'takes the key on stdin and keeps secrets in the encrypted file',
    () =>
      withSpawned(
        (dir) => [
          '--workspace',
          join(dir, 'workspace'),
          '--token',
          't',
          '--secrets',
          join(dir, 'secrets.json.enc'),
        ],
        async (dir, child) => {
          const path = join(dir, 'secrets.json.enc')
          const key = randomBytes(32)
          void child.stdin.write(`${key.toString('base64')}\n`)
          void child.stdin.flush()
          const { url } = await ready(child)

          const response = await fetch(`${url}/api/settings`, {
            method: 'POST',
            headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
            body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-e2e-secret' }),
          })
          expect(response.status).toBe(200)

          void child.stdin.end()
          expect(await child.exited).toBe(0)
          expect(await new Response(child.stderr).text()).toContain('may name any file this process can read')

          expect(await readFile(path, 'utf8')).not.toContain('sk-e2e-secret')
          expect((await stat(path)).mode & 0o777).toBe(0o600)
          expect(await encryptedFileSecrets(path, key).get('_app', 'anthropicApiKey')).toBe('sk-e2e-secret')
          await expect(
            encryptedFileSecrets(path, randomBytes(32)).get('_app', 'anthropicApiKey'),
          ).rejects.toThrow(/different key/)
        },
      ),
    30_000,
  )

  test.concurrent(
    'exits when stdin closes during startup, before it is ready',
    () =>
      withSpawned(
        (dir) => ['--workspace', join(dir, 'workspace'), '--secrets', join(dir, 'secrets.json.enc')],
        async (_dir, child) => {
          void child.stdin.write(`${randomBytes(32).toString('base64')}\n`)
          void child.stdin.end()
          // oxlint-disable-next-line etlo/no-sleep-in-tests -- the race's ceiling: a child that never exits fails the test instead of hanging it
          expect(await Promise.race([child.exited, Bun.sleep(10_000).then(() => 'still running')])).toBe(0)
        },
      ),
    30_000,
  )

  test.concurrent(
    'ETLO_PLAIN_WAREHOUSE=1 keeps the warehouse plain even with a key on stdin',
    () =>
      withSpawned(
        (dir) => ['--workspace', join(dir, 'workspace'), '--secrets', join(dir, 'secrets.json.enc')],
        async (dir, child) => {
          void child.stdin.write(`${randomBytes(32).toString('base64')}\n`)
          void child.stdin.flush()
          await ready(child)
          void child.stdin.end()
          expect(await child.exited).toBe(0)

          expect(await new Response(child.stderr).text()).toContain(
            'warehouse is not encrypted: ETLO_PLAIN_WAREHOUSE is set',
          )
          const plain = await DuckDBInstance.create(join(dir, 'workspace', 'warehouse.duckdb'))
          plain.closeSync()
        },
        { ETLO_PLAIN_WAREHOUSE: '1' },
      ),
    30_000,
  )

  test.concurrent(
    'takes the key from a file and serves several workspaces on the given host',
    () =>
      withSpawned(
        (dir) => [
          '--workspace',
          `main_office=${join(dir, 'office')}`,
          '--workspace',
          `team=${join(dir, 'team')}`,
          '--host',
          '0.0.0.0',
          '--token',
          't',
          '--secrets-key-file',
          join(dir, 'keys', 'secrets.key'),
        ],
        async (dir, child) => {
          const keyPath = join(dir, 'keys', 'secrets.key')
          const { url, token } = await ready(child)
          expect(token).toBe('t')
          expect(url).toBe(url.match(/^http:\/\/0\.0\.0\.0:\d+$/)![0])
          const base = url.replace('0.0.0.0', '127.0.0.1')
          const headers = { Authorization: 'Bearer t', 'Content-Type': 'application/json' }

          const saved = await fetch(`${base}/w/team/api/settings`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ provider: 'anthropic', apiKey: 'sk-team-secret' }),
          })
          expect(saved.status).toBe(200)
          const office = (await (await fetch(`${base}/api/settings`, { headers })).json()) as {
            hasApiKey: boolean
          }
          expect(office.hasApiKey).toBe(false)
          const team = (await (await fetch(`${base}/w/team/api/settings`, { headers })).json()) as {
            hasApiKey: boolean
          }
          expect(team.hasApiKey).toBe(true)
          expect((await fetch(`${base}/w/other/api/settings`, { headers })).status).toBe(404)

          const refused = await fetch(`${base}/api/query`, {
            method: 'POST',
            headers,
            body: JSON.stringify({ sql: `select current_setting('memory_limit') as memory` }),
          })
          expect(refused.status).toBe(400)
          expect(await refused.json()).toMatchObject({ error: expect.stringContaining('current_setting') })

          const preflight = await fetch(`${base}/api/overview`, {
            method: 'OPTIONS',
            headers: { origin: 'http://localhost:5173' },
          })
          expect(preflight.headers.get('access-control-allow-origin')).toBeNull()

          void child.stdin.end()
          expect(await child.exited).toBe(0)
          const log = await new Response(child.stderr).text()
          expect(log).toContain('DuckDB runs with 256.0 MiB of memory')
          expect(log).toContain('created a new secrets key')
          expect(log).toContain('engine listening on http://0.0.0.0:')
          expect(log).toContain('confined to each workspace')

          const key = parseSecretsKey(await readFile(keyPath, 'utf8'))
          expect((await stat(keyPath)).mode & 0o777).toBe(0o600)
          const secrets = encryptedFileSecrets(join(dir, 'keys', 'secrets.json'), key)
          expect(await secrets.get('team/_app', 'anthropicApiKey')).toBe('sk-team-secret')
          expect(await secrets.get('_app', 'anthropicApiKey')).toBeNull()
        },
        { ETLO_MEMORY_LIMIT: '512MiB' },
      ),
    30_000,
  )

  test.concurrent(
    'refuses a key file that others can read, and a workspace id used twice',
    () =>
      withProcessDir(async (dir) => {
        const keyPath = join(dir, 'secrets.key')
        await writeFile(keyPath, `${randomBytes(32).toString('base64')}\n`, { mode: 0o644 })
        const children = [
          spawnEngine(['--workspace', join(dir, 'workspace'), '--secrets-key-file', keyPath]),
          spawnEngine(['--workspace', join(dir, 'a'), '--workspace', join(dir, 'b')]),
          spawnEngine(['--workspace', join(dir, 'a'), '--file-access', 'anywhere']),
        ] as const
        try {
          const read = async (c: ReturnType<typeof spawnEngine>) =>
            [await c.exited, await new Response(c.stderr).text()] as const
          const [keyErr, dupErr, accessErr] = await Promise.all([
            read(children[0]),
            read(children[1]),
            read(children[2]),
          ])
          expect(keyErr[0]).not.toBe(0)
          expect(keyErr[1]).toContain(`chmod 600 ${keyPath}`)
          expect(dupErr[0]).not.toBe(0)
          expect(dupErr[1]).toContain('--workspace <id>=<path>')
          expect(accessErr[0]).not.toBe(0)
          expect(accessErr[1]).toContain('--file-access anywhere: give "process"')
        } finally {
          for (const c of children) c.kill()
          await Promise.all(children.map((c) => c.exited.catch(() => {})))
        }
      }),
    30_000,
  )

  test.concurrent(
    'refuses a secrets file inside the workspace',
    () =>
      withSpawned(
        (dir) => ['--workspace', dir, '--secrets', join(dir, 'secrets.json.enc')],
        async (_dir, child) => {
          void child.stdin.write(`${randomBytes(32).toString('base64')}\n`)
          void child.stdin.flush()
          expect(await child.exited).not.toBe(0)
          expect(await new Response(child.stderr).text()).toContain("can't be inside the workspace")
        },
      ),
    30_000,
  )
})
