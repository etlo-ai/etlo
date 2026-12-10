import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { buildAgent } from '../agent/agent.ts'
import { projectTools } from '../agent/project-tools.ts'
import { PermissionDenied } from '../auth/principal.ts'
import { memorySecrets } from '../testing/memory-secrets.ts'
import {
  cleanup,
  demoEngine,
  member,
  openTestEngine,
  owner,
  viewer,
  workspaceOf,
} from '../testing/harness.ts'
import { keyApi, step } from './fixtures.ts'

afterEach(cleanup)

describe('sync_status wait cap and access', () => {
  test('refuses waitSeconds above the cap, negative, without sourceId, or on an unknown source without waiting', async () => {
    const engine = await openTestEngine({ blank: false })
    const prompts: unknown[] = []
    const script = [
      step({ tool: 'sync_status', input: { sourceId: 'demo', waitSeconds: 61 } }),
      step({ tool: 'sync_status', input: { sourceId: 'demo', waitSeconds: 3600 } }),
      step({ tool: 'sync_status', input: { sourceId: 'demo', waitSeconds: -1 } }),
      step({ tool: 'sync_status', input: { waitSeconds: 10 } }),
      step({ tool: 'sync_status', input: { sourceId: 'missing', waitSeconds: 10 } }),
      step({ text: 'Done.' }),
    ]
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: owner, timezone: UTC })

    const started = performance.now()
    await (await agent.stream({ prompt: 'Probe sync_status wait' })).consumeStream()
    expect(performance.now() - started).toBeLessThan(5_000)

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).toContain('Invalid input for tool sync_status')
    expect(transcript).toContain('Send sourceId with waitSeconds')
    expect(transcript).toContain('Unknown source \\"missing\\"')

    await expect(engine.waitForSync(owner, 'demo', 60_001)).rejects.toThrow(
      'Wait duration must be between 0 and 60 seconds',
    )
    await expect(engine.waitForSync(owner, 'demo', -1)).rejects.toThrow(
      'Wait duration must be between 0 and 60 seconds',
    )
    await expect(engine.waitForSync(owner, 'demo', Number.NaN)).rejects.toThrow(
      'Wait duration must be between 0 and 60 seconds',
    )
    await expect(engine.waitForSync(owner, 'missing', 1_000)).rejects.toThrow('Unknown source "missing"')
  })

  test('is a read tool offered to members in chat, never in the dashboard editor, and viewers cannot run turns', async () => {
    const engine = await demoEngine()
    const model = new MockLanguageModelV4({ doStream: async () => step({ text: 'Done.' }) })

    expect(Object.keys(buildAgent(engine, model, { principal: member, timezone: UTC }).tools)).toContain(
      'sync_status',
    )
    expect(
      Object.keys(
        buildAgent(
          engine,
          model,
          { principal: owner, timezone: UTC, dashboardId: 'sales', editor: {} },
          {
            dashboardId: 'sales',
            turnId: 't1',
          },
        ).tools,
      ),
    ).not.toContain('sync_status')
    await expect(
      engine.streamAgentTurn(viewer, {
        messages: [{ id: 'u1', role: 'user', parts: [{ type: 'text', text: 'Check sync' }] }],
      }),
    ).rejects.toBeInstanceOf(PermissionDenied)
  })
})

describe('reading several models at once', () => {
  test('path-like names in a batch read no file outside models and return partial errors only for bad names', async () => {
    const engine = await demoEngine()
    await writeFile(join(workspaceOf(engine).root, 'planted.sql'), 'select 42 as planted_42')
    const bad = ['../planted', '../../planted', 'models/../planted', '/etc/passwd']
    const prompts: unknown[] = []
    const script = [
      step({ tool: 'get_model', input: { names: ['deals', ...bad, 'monthly_revenue'] } }),
      step({
        tool: 'get_model',
        input: { names: Array.from({ length: 101 }, (_, index) => `m_${index}`) },
      }),
      step({ text: 'Done.' }),
    ]
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const agent = buildAgent(engine, model, { principal: member, timezone: UTC })

    await (await agent.stream({ prompt: 'Read several models' })).consumeStream()

    const transcript = JSON.stringify(prompts.at(-1))
    expect(transcript).not.toContain('planted_42')
    expect(transcript).not.toContain('root:')
    expect(transcript).toContain('left join demo.owner o on o.id = d.owner_id')
    expect(transcript.match(/Unknown model/g)).toHaveLength(bad.length)
    expect(transcript).toContain('Invalid input for tool get_model')
  })
})

describe('save_model partitionBy security probes', () => {
  test('refuses SQL injection and invalid identifiers in partitionBy before writing files, refuses viewers, and masks secrets', async () => {
    const secret = 'SUPERSECRET_PART_KEY_999'
    const secrets = memorySecrets()
    const engine = await openTestEngine({ allowPrivateNetwork: true, secrets })
    const { spec } = keyApi(secret)
    await engine.saveConnector(owner, spec())
    await engine.createSource(owner, {
      id: 'keyed',
      name: 'Keyed',
      connector: 'keyed',
      config: { key: secret },
    })
    await engine.saveModel(owner, 'victim', 'select 1 as id')

    const sql = "select 1 as id, date '2026-01-01' as order_date"
    const probes = [
      'order_date; drop table models.victim',
      'order_date" or 1=1 --',
      '../outside',
      '123_bad',
      'a.b',
      '',
    ]
    for (const bad of probes) {
      await expect(engine.saveModel(owner, 'probe', sql, { partitionBy: bad })).rejects.toThrow(
        'Invalid partitionBy',
      )
      expect(existsSync(join(workspaceOf(engine).root, 'models', 'probe.sql'))).toBe(false)
      expect(existsSync(join(workspaceOf(engine).root, 'models', 'probe.json'))).toBe(false)
    }

    const secretErr = await engine
      .saveModel(owner, 'secret_probe', sql, { partitionBy: secret })
      .catch((caught: unknown) => caught)
    expect(secretErr).toBeInstanceOf(Error)
    expect((secretErr as Error).message).not.toContain(secret)
    expect((secretErr as Error).message).toContain('***')

    const tools = projectTools(engine, viewer)
    await expect(
      tools.save_model.execute!(
        { name: 'viewer_part', sql, partitionBy: 'order_date' },
        { toolCallId: 'probe-viewer', messages: [], abortSignal: new AbortController().signal, context: {} },
      ),
    ).rejects.toBeInstanceOf(PermissionDenied)

    expect((await engine.query(owner, 'select id from models.victim')).rows).toEqual([{ id: 1 }])
  })
})
