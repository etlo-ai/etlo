import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PINNED_CLIS } from '../../src/agent/sign-ins/manifest.ts'
import { cleanup } from '../../src/testing/harness.ts'
import { pickCodexAuthFile, setUpModel, signInFolders } from './agent-model.ts'

afterEach(cleanup)

describe('provider sign-ins', () => {
  test('its folders go with the harness cleanup, as an interrupt runs it', async () => {
    const folders = await signInFolders('/nowhere', () => new URL('http://127.0.0.1:0'))
    const data = dirname(folders.cli.workingFolders)
    expect(existsSync(data)).toBe(true)

    await cleanup()

    expect(existsSync(data)).toBe(false)
  })

  test('a cached Claude build marked verified with no executable is refused with the folder to delete', async () => {
    const cliDir = await mkdtemp(join(tmpdir(), 'etlo-agent-model-'))
    const pinned = join(cliDir, PINNED_CLIS.claude?.cli ?? '', PINNED_CLIS.claude?.version ?? '')
    await mkdir(pinned, { recursive: true })
    await writeFile(join(pinned, '.verified'), '{}')

    const setup = await setUpModel({ apiKey: undefined, cliDir, progress: () => undefined })

    expect(setup).toEqual({ kind: 'refused', message: expect.stringContaining(`Delete ${pinned}`) })
    await rm(cliDir, { recursive: true, force: true })
  })

  test('a cached Codex build marked verified with no executable is refused with the folder to delete and OPENAI_API_KEY hint', async () => {
    const cliDir = await mkdtemp(join(tmpdir(), 'etlo-agent-model-codex-'))
    const pinned = join(cliDir, PINNED_CLIS.chatgpt?.cli ?? '', PINNED_CLIS.chatgpt?.version ?? '')
    await mkdir(pinned, { recursive: true })
    await writeFile(join(pinned, '.verified'), '{}')

    const setup = await setUpModel({
      provider: 'codex',
      apiKey: 'sk-ant-ignored',
      openaiApiKey: undefined,
      cliDir,
      progress: () => undefined,
    })

    expect(setup).toEqual({
      kind: 'refused',
      message: expect.stringContaining(`Delete ${pinned}`),
    })
    if (setup.kind === 'refused') expect(setup.message).toContain('OPENAI_API_KEY')
    await rm(cliDir, { recursive: true, force: true })
  })

  test('pickCodexAuthFile prefers a ChatGPT token login over an earlier API-key auth.json', async () => {
    const root = await mkdtemp(join(tmpdir(), 'etlo-codex-auth-'))
    const apiKeyDir = join(root, 'env')
    const chatGptDir = join(root, 'app')
    await mkdir(apiKeyDir, { recursive: true })
    await mkdir(chatGptDir, { recursive: true })
    await writeFile(
      join(apiKeyDir, 'auth.json'),
      JSON.stringify({ auth_mode: 'api_key', OPENAI_API_KEY: 'sk-1' }),
    )
    const emptyTokensDir = join(root, 'empty')
    await mkdir(emptyTokensDir, { recursive: true })
    await writeFile(join(emptyTokensDir, 'auth.json'), JSON.stringify({ auth_mode: 'chatgpt', tokens: {} }))
    await writeFile(
      join(chatGptDir, 'auth.json'),
      JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'tok' } }),
    )

    expect(await pickCodexAuthFile([apiKeyDir, emptyTokensDir, chatGptDir])).toBe(
      join(chatGptDir, 'auth.json'),
    )
    expect(await pickCodexAuthFile([apiKeyDir])).toBe(join(apiKeyDir, 'auth.json'))
    await rm(root, { recursive: true, force: true })
  })
})
