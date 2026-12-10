import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ClaudeQuery } from './claude/cli.ts'
import { claudePlan, claudeStage, fakeClaude } from './claude/fake.ts'
import { codexSignIn, fakeCodex } from './codex/fake.ts'
import type { CodexSpawn } from './codex/rpc.ts'
import { type Pins, signInsOn, tempFolder, untilStatus } from './fakes.ts'

export const exists = (path: string) => existsSync(path)

export async function claudeSignIns(status: object, options: Parameters<typeof signInsOn>[1] = {}) {
  const stage = await claudeStage(status)
  const opened = await signInsOn({ claude: fakeClaude(stage) }, options)
  return { ...opened, stage }
}

export async function codexSignIns(options: Parameters<typeof signInsOn>[1] = {}) {
  const stage = await tempFolder('etlo-fake-codex-')
  const opened = await signInsOn({ chatgpt: fakeCodex(stage) }, options)
  return { ...opened, stage }
}

export const claudeModels = [
  { value: 'default', displayName: 'Default (recommended)', description: 'Opus for complex work' },
  { value: 'sonnet', displayName: 'Sonnet', description: 'For everyday tasks' },
  { value: 'haiku', displayName: 'Haiku', description: 'Fastest' },
]

export const codexModels = [{ id: 'gpt-codex', model: 'gpt-codex', displayName: 'GPT Codex', hidden: false }]

export async function signedInClaude(options: { models?: object[]; query?: ClaudeQuery; pins?: Pins } = {}) {
  const stage = await claudeStage(claudePlan)
  if (options.models) await writeFile(join(stage, 'models.json'), JSON.stringify(options.models))
  const scripted = options.query ? { claudeQuery: options.query } : undefined
  const opened = await signInsOn({ claude: fakeClaude(stage) }, { scripted, pins: options.pins })
  await opened.signIns.start('claude')
  await untilStatus(opened.signIns, 'claude', 'signed_in')
  return { ...opened, stage }
}

export async function signedInCodex(spawn: CodexSpawn) {
  const opened = await codexSignIns({ scripted: { codexSpawn: spawn } })
  await codexSignIn(opened.codexHome)
  await opened.signIns.start('chatgpt')
  await untilStatus(opened.signIns, 'chatgpt', 'signed_in')
  return opened
}
