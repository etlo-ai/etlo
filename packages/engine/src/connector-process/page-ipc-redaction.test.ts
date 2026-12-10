import { afterAll, describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { CallContext } from '@etlo/connector-sdk'
import type { SessionStart } from '../connector-side/session-start.ts'
import { SubprocessLauncher } from './subprocess-launcher.ts'

const folders: string[] = []
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true })
})

function startWithSecrets(secrets: Record<string, string>): SessionStart {
  return {
    config: {},
    secrets,
    hosts: [{ host: '127.0.0.1', kind: 'fixed' }],
    hostKeys: {},
    guard: { allowPrivateNetwork: true, networkAccess: 'private' },
    fileAccess: 'process',
    limits: {},
  }
}

describe('browser page IPC forwarding', () => {
  test('redacts saved secrets from page errors in SubprocessSession.forward() before sending the IPC answer to the child', async () => {
    const secret = 'SUBPROC_PAGE_SECRET_999'
    const dir = mkdtempSync(join(tmpdir(), 'etlo-page-ipc-'))
    folders.push(dir)
    const entry = join(dir, 'page-probe-child.ts')
    writeFileSync(
      entry,
      `
      let pendingAnswer
      process.on('message', (msg) => {
        if (msg.type === 'start') {
          process.send({ type: 'started' })
        } else if (msg.type === 'answer' && pendingAnswer) {
          const resolve = pendingAnswer
          pendingAnswer = undefined
          resolve(msg)
        } else if (msg.type === 'call') {
          new Promise((resolve) => {
            pendingAnswer = resolve
            process.send({ type: 'page', question: 1, op: { op: 'navigate', args: ['https://example.com'] } })
          }).then((answer) => {
            process.send({ type: 'done', call: msg.call, result: [answer] })
          })
        } else if (msg.type === 'stop') {
          process.exit(0)
        }
      })
      process.send({ type: 'ready' })
      `,
    )

    const launcher = new SubprocessLauncher({ testEntry: entry })
    const failingPage = {
      navigate: async () => {
        throw new Error(`navigation failed with ${secret}`)
      },
      fetch: async () => {
        throw new Error('unused')
      },
      signIn: async () => {
        throw new Error('unused')
      },
      extract: async () => {
        throw new Error('unused')
      },
      readStream: async () => {},
      close: async () => {},
    }
    const ctx: CallContext = {
      secrets: { apiKey: secret },
      signal: new AbortController().signal,
      log() {},
      debug() {},
    }

    const session = await launcher.open(
      { kind: 'builtin', id: 'probe' },
      startWithSecrets({ apiKey: secret }),
      failingPage,
    )
    try {
      const [answer] = (await session.discover(ctx, { landed: [] })) as unknown as [
        { type: string; question: number; error?: string },
      ]
      expect(answer.error).toBe('navigation failed with ***')
      expect(answer.error).not.toContain(secret)
    } finally {
      await session.close()
    }

    const noPageSession = await launcher.open(
      { kind: 'builtin', id: 'probe' },
      startWithSecrets({ apiKey: secret }),
    )
    try {
      const [answer] = (await noPageSession.discover(ctx, { landed: [] })) as unknown as [
        { type: string; question: number; error?: string },
      ]
      expect(answer.error).toContain('This connector has no page')
    } finally {
      await noPageSession.close()
    }
  })
})
