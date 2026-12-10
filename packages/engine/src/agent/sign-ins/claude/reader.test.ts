import { afterEach, expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UIMessageChunk } from 'ai'
import type { Engine } from '../../../engine.ts'
import {
  cleanup,
  demoEngine,
  onCleanup,
  owner,
  serveTestEngine,
  silentLogger,
} from '../../../testing/harness.ts'
import { cliTurnFor, downloadedClis, fakeBinary, testProcesses } from '../fakes.ts'
import { ClaudeCli, type ClaudeQuery } from './cli.ts'
import { scriptedClaude } from './fake.ts'

afterEach(cleanup)

const user = (text: string) => ({ id: crypto.randomUUID(), role: 'user', parts: [{ type: 'text', text }] })

const signInEnvironment = { HOME: '/Users/ada', PATH: '/usr/bin:/bin', DISABLE_UPDATES: '1' }

async function claudeEngine(query: ClaudeQuery) {
  const folder = await mkdtemp(join(tmpdir(), 'etlo-claude-stream-'))
  onCleanup(() => rm(folder, { recursive: true, force: true }))
  const workingFolder = join(folder, 'claude-cwd')
  const processes = await testProcesses()
  const claude = new ClaudeCli({ processes, log: silentLogger, scripted: { claudeQuery: query } })
  const { downloads } = await downloadedClis({ claude: fakeBinary('claude') })
  let url: URL | undefined
  const engine: Engine = await demoEngine({
    agentRuntime: async () =>
      cliTurnFor(engine, {
        id: 'claude',
        cli: claude,
        hold: () => downloads.hold('claude'),
        processes,
        mcpUrl: url!,
        workingFolder,
        environment: signInEnvironment,
        log: silentLogger,
      }),
  })
  const server = serveTestEngine(engine)
  url = new URL('/_mcp/turn', server.url)
  return engine
}

test('streamed MCP tool_use deltas open the tool call early and merge with the MCP execution', async () => {
  const wonDeals = { name: 'won_deals', sql: 'select * from models.deals where is_won' }
  const dashboard = {
    id: 'velocity',
    title: 'Deal velocity',
    blocks: [
      {
        id: 'won_by_owner',
        title: 'Won by owner',
        type: 'bar',
        x: 'owner',
        y: 'won',
        sql: 'select owner, sum(amount) as won from models.won_deals group by 1 order by 2 desc',
      },
    ],
  }
  const json = JSON.stringify(dashboard)
  const split = Math.floor(json.length / 2)
  const { query } = scriptedClaude([
    [
      { call: 'save_model', input: wonDeals },
      { text: 'Building the dashboard now.' },
      {
        call: 'save_dashboard',
        input: dashboard,
        streamInput: [json.slice(0, split), json.slice(split)],
      },
      { text: 'Dashboard saved.' },
    ],
  ])
  const engine = await claudeEngine(query)

  const turn = await engine.streamAgentTurn(owner, { messages: [user('Build a deal velocity dashboard')] })
  const chunks: UIMessageChunk[] = await Array.fromAsync(turn.stream)
  const ending = await turn.ended

  const started = chunks.find(
    (chunk) => chunk.type === 'tool-input-start' && chunk.toolName === 'save_dashboard',
  )
  expect(started).toBeDefined()
  const toolCallId = started && 'toolCallId' in started ? started.toolCallId : ''
  const deltas = chunks.filter(
    (chunk) => chunk.type === 'tool-input-delta' && chunk.toolCallId === toolCallId,
  )
  expect(deltas.map((chunk) => ('inputTextDelta' in chunk ? chunk.inputTextDelta : '')).join('')).toBe(json)
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-input-available',
      toolCallId,
      toolName: 'save_dashboard',
    }),
  )
  expect(chunks).toContainEqual(
    expect.objectContaining({
      type: 'tool-output-available',
      toolCallId,
    }),
  )
  const answer = ending.messages.at(-1)!
  expect(answer.parts.filter((part) => part.type === 'tool-save_dashboard')).toHaveLength(1)
  expect(answer.parts.find((part) => part.type === 'tool-save_dashboard')).toMatchObject({
    toolCallId,
    state: 'output-available',
  })
})
