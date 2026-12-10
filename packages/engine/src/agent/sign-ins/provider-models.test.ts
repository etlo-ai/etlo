import { afterEach, expect, test } from 'bun:test'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, owner } from '../../testing/harness.ts'
import { claudePlan, claudeStage, fakeClaude, scriptedClaude } from './claude/fake.ts'
import { codexSignIn } from './codex/fake.ts'
import { engineWithClis, untilSetup, untilStatus } from './fakes.ts'
import { claudeModels, codexSignIns, signedInClaude } from './provider-sign-ins-fixtures.ts'

afterEach(cleanup)

async function claudeEngine(models?: object[]) {
  const stage = await claudeStage(claudePlan)
  if (models) await writeFile(join(stage, 'models.json'), JSON.stringify(models))
  const { engine } = await engineWithClis({ claude: fakeClaude(stage) })
  await engine.signIn(owner, 'claude')
  await untilSetup(engine, 'claude', 'signed_in')
  return { engine, stage }
}

async function sdkStarts(stage: string) {
  const runs = await readFile(join(stage, 'runs.log'), 'utf8')
  return runs.split('\n').filter((line) => line.includes('stream-json')).length
}

test("on Claude, the model picker lists Claude Code's own models, the first one the default, and keeps the list", async () => {
  const { engine, stage } = await claudeEngine(claudeModels)

  const settings = await engine.agentSettings(owner)
  const list = await engine.agentModels(owner)

  const listed = [
    { id: 'default', label: 'Default (recommended)' },
    { id: 'sonnet', label: 'Sonnet' },
    { id: 'haiku', label: 'Haiku' },
  ]
  expect(settings).toMatchObject({ runsOn: 'claude', model: 'default', modelLabel: 'Default (recommended)' })
  expect(settings.providers.find((provider) => provider.id === settings.provider)?.models).toEqual(listed)
  expect(list).toEqual({ provider: 'anthropic', models: listed, source: 'cli' })
  expect(await sdkStarts(stage)).toBe(1)
})

test('a scripted Claude Code answers the listing in place of the downloaded one, as it answers a turn', async () => {
  const models = [{ value: 'scripted', displayName: 'Scripted', description: '' }]
  const { query, calls } = scriptedClaude([], { models })
  const { signIns, stage } = await signedInClaude({ query })

  const list = await signIns.models('claude')

  expect(list).toEqual({
    provider: 'anthropic',
    source: 'cli',
    models: [{ id: 'scripted', label: 'Scripted' }],
  })
  expect(await sdkStarts(stage)).toBe(0)
  expect(calls[0]?.options).toMatchObject({ tools: [], settingSources: [], strictMcpConfig: true })
})

test('a model picked on Claude stays the one the settings show', async () => {
  const { engine } = await claudeEngine(claudeModels)

  await engine.updateAgentSettings(owner, { model: 'sonnet' })

  expect(await engine.agentSettings(owner)).toMatchObject({ model: 'sonnet', modelLabel: 'Sonnet' })
})

test("on ChatGPT, the model picker lists Codex's model/list across its pages, without hidden models", async () => {
  const { signIns, stage, codexHome } = await codexSignIns()
  const model = (id: string, displayName: string, hidden = false) => ({
    id,
    model: id,
    displayName,
    description: '',
    hidden,
    isDefault: false,
  })
  const models = [
    model('gpt-codex', 'GPT Codex'),
    model('gpt-codex-old', 'GPT Codex (old)', true),
    model('gpt-mini', 'GPT Mini'),
    model('gpt-max', 'GPT Max'),
  ]
  await writeFile(join(stage, 'models.json'), JSON.stringify(models))
  await codexSignIn(codexHome)
  await signIns.start('chatgpt')
  await untilStatus(signIns, 'chatgpt', 'signed_in')

  const list = await signIns.models('chatgpt')

  expect(list).toEqual({
    provider: 'openai',
    source: 'cli',
    models: [
      { id: 'gpt-codex', label: 'GPT Codex' },
      { id: 'gpt-mini', label: 'GPT Mini' },
      { id: 'gpt-max', label: 'GPT Max' },
    ],
  })
})

test('a CLI that cannot list its models falls back to the built-in list, says why, and is asked again', async () => {
  const { signIns, stage } = await signedInClaude()

  const failed = await signIns.models('claude')
  await writeFile(join(stage, 'models.json'), JSON.stringify(claudeModels))
  const listed = await signIns.models('claude')

  expect(failed).toMatchObject({ provider: 'anthropic', source: 'default', error: expect.any(String) })
  expect(failed.models.map((model) => model.id)).toContain('claude-opus-5-5')
  expect(listed).toMatchObject({
    source: 'cli',
    models: [{ id: 'default' }, { id: 'sonnet' }, { id: 'haiku' }],
  })
})

test('on a sign-in, the model list of the API key provider stays the provider’s own', async () => {
  const { engine } = await claudeEngine(claudeModels)

  const openai = await engine.agentModels(owner, 'openai')

  expect(openai).toMatchObject({ provider: 'openai', source: 'default' })
  expect(openai.models[0]?.id).toBe('gpt-6.1-sol')
})
