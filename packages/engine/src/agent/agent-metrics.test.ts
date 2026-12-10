import { afterEach, describe, expect, test } from 'bun:test'
import { mkdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { cleanup, historyOf, openTestEngine, owner, workspaceOf } from '../testing/harness.ts'
import type { AgentUIMessage } from './agent.ts'
import { converse, scriptedModel, step, toolOutput, user } from './agent-fixtures.ts'
import { stubEarlierToolResults } from './tool-result-stubs.ts'

afterEach(cleanup)

describe('in-app agent metric tools and model metadata', () => {
  test('save_model, get_model, get_project, list_metrics, save_metric, query_metric, and delete_metric work in an agent turn and undo cleanly', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: {
          name: 'deals',
          sql: "select 1 as id, date '2026-02-10' as closed_at, 'EMEA' as country_region, true as is_won, 250.0 as amount",
          description: 'Closed deals',
          timeColumn: 'closed_at',
          dimensions: { region: { label: 'Region', column: 'country_region' } },
          notes: 'Verified daily',
        },
      }),
      step({ tool: 'get_model', input: { name: 'deals' } }),
      step({
        tool: 'save_metric',
        input: {
          id: 'won_revenue',
          label: 'Won Revenue',
          model: 'deals',
          sql: 'sum(amount)',
          rows: 'is_won',
          category: 'Revenue',
          defaultPeriod: '2026-01-01..2026-03-31',
          target: 500,
          format: 'currency',
        },
      }),
      step({ tool: 'get_project', input: {} }),
      step({ tool: 'list_metrics', input: {} }),
      step({ tool: 'query_metric', input: { metric: 'won_revenue', breakdown: 'region' } }),
      step({ text: 'Created deals and won_revenue.' }),
    ])

    const engine = await openTestEngine({
      clock: () => new Date('2026-03-15T12:00:00.000Z'),
      languageModel: async () => model,
    })
    await rm(join(workspaceOf(engine).root, 'metrics'), { recursive: true, force: true })
    await mkdir(join(workspaceOf(engine).root, 'metrics'), { recursive: true })
    await rm(join(workspaceOf(engine).root, 'dashboards', 'sales.json'), { force: true })

    await converse(engine, { messages: [user('Define deals model and won_revenue metric')] })

    const modelOut = toolOutput(prompts[2], 'get_model') as { type: 'json'; value: Record<string, unknown> }
    expect(modelOut.value).toMatchObject({
      name: 'deals',
      description: 'Closed deals',
      timeColumn: 'closed_at',
      dimensions: { region: { label: 'Region', column: 'country_region' } },
      notes: 'Verified daily',
    })

    const projectOut = toolOutput(prompts[4], 'get_project') as {
      type: 'json'
      value: {
        models: { name: string; description?: string; timeColumn?: string }[]
        metrics: { id: string; category?: string; target?: number }[]
      }
    }
    expect(projectOut.value.models.find((m) => m.name === 'deals')).toMatchObject({
      description: 'Closed deals',
      timeColumn: 'closed_at',
    })
    expect(projectOut.value.metrics).toContainEqual(
      expect.objectContaining({ id: 'won_revenue', category: 'Revenue', target: 500 }),
    )

    const listOut = toolOutput(prompts[5], 'list_metrics') as {
      type: 'json'
      value: { metrics: { id: string }[] }
    }
    expect(listOut.value.metrics.map((m) => m.id)).toEqual(['won_revenue'])

    const queryOut = toolOutput(prompts[6], 'query_metric') as {
      type: 'json'
      value: { rows: Record<string, unknown>[]; target?: number; trust: { timezone: string } }
    }
    expect(queryOut.value.rows).toEqual([{ region: 'EMEA', value: 250 }])
    expect(queryOut.value.target).toBe(500)
    expect(queryOut.value.trust.timezone).toBeTruthy()

    const latest = (await historyOf(engine).log(5))[0]!
    expect(latest.turnId).not.toBeNull()
    await engine.undo(owner, { turnId: latest.turnId! })
    expect((await engine.metricList(owner)).metrics).toEqual([])
  })

  test('stubs large list_metrics and query_metric outputs from earlier turns as read-only tools', () => {
    const hugeRows = Array.from({ length: 60 }, (_, i) => ({ period: `2026-01-${i}`, value: i * 100 }))
    const messages = [
      {
        id: 'u1',
        role: 'user',
        parts: [{ type: 'text', text: 'check revenue' }],
      },
      {
        id: 'a1',
        role: 'assistant',
        parts: [
          {
            type: 'tool-query_metric',
            toolCallId: 'c1',
            state: 'output-available',
            input: { metric: 'won_revenue' },
            output: { metric: { id: 'won_revenue' }, rows: hugeRows, sql: 'select ...' },
          },
          {
            type: 'tool-list_metrics',
            toolCallId: 'c2',
            state: 'output-available',
            input: {},
            output: {
              metrics: Array.from({ length: 30 }, (_, i) => ({ id: `metric_${i}`, label: `Metric ${i}` })),
              unreadable: [],
            },
          },
        ],
      },
      {
        id: 'u2',
        role: 'user',
        parts: [{ type: 'text', text: 'thanks' }],
      },
    ] as unknown as AgentUIMessage[]

    const stubbed = stubEarlierToolResults(messages)
    const parts = stubbed[1]!.parts as { output: { omitted: boolean; summary: string; note: string } }[]
    expect(parts[0]!.output.omitted).toBe(true)
    expect(parts[0]!.output.summary).toContain('won_revenue')
    expect(parts[0]!.output.note).toContain('Call query_metric again')
    expect(parts[1]!.output.omitted).toBe(true)
    expect(parts[1]!.output.summary).toContain('30 metrics')
    expect(parts[1]!.output.note).toContain('Call list_metrics again')
  })

  test('saves, discovers, queries, and reader-guards cross-model derived metrics through agent tools', async () => {
    const { model, prompts } = scriptedModel([
      step({
        tool: 'save_model',
        input: {
          name: 'ad_spend_daily',
          sql: "select date '2026-01-10' as spend_date, 'EMEA' as geo_region, 'google' as channel, 600.0 as spend",
          timeColumn: 'spend_date',
          dimensions: {
            region: { label: 'Region', column: 'geo_region' },
            channel: { label: 'Channel' },
          },
        },
      }),
      step({
        tool: 'save_model',
        input: {
          name: 'customers',
          sql: "select * from (values (1, date '2026-01-12', 'EMEA'), (2, date '2026-01-15', 'EMEA'), (3, date '2026-01-20', 'EMEA')) t(id, signup_date, country_region)",
          timeColumn: 'signup_date',
          dimensions: {
            region: { label: 'Region', column: 'country_region' },
          },
        },
      }),
      step({
        tool: 'save_metric',
        input: { id: 'ad_spend', label: 'Ad Spend', model: 'ad_spend_daily', sql: 'sum(spend)' },
      }),
      step({
        tool: 'save_metric',
        input: { id: 'new_customers', label: 'New Customers', model: 'customers', sql: 'count(*)' },
      }),
      step({
        tool: 'save_metric',
        input: {
          id: 'cac',
          label: 'CAC',
          metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
          sql: 'ad_spend / nullif(new_customers, 0)',
          category: 'Growth',
          defaultPeriod: '2026-01-01..2026-01-31',
          target: 150,
          format: 'currency',
        },
      }),
      step({ tool: 'get_project', input: {} }),
      step({ tool: 'list_metrics', input: { model: 'customers' } }),
      step({ tool: 'query_metric', input: { metric: 'cac', breakdown: 'region' } }),
      step({ tool: 'delete_metric', input: { id: 'ad_spend' } }),
      step({ text: 'Created CAC derived metric.' }),
    ])

    const engine = await openTestEngine({
      clock: () => new Date('2026-03-15T12:00:00.000Z'),
      languageModel: async () => model,
    })
    await rm(join(workspaceOf(engine).root, 'metrics'), { recursive: true, force: true })
    await mkdir(join(workspaceOf(engine).root, 'metrics'), { recursive: true })
    await rm(join(workspaceOf(engine).root, 'dashboards', 'sales.json'), { force: true })

    await converse(engine, { messages: [user('Define cross-model CAC metric')] })

    const projectOut = toolOutput(prompts[6], 'get_project') as {
      type: 'json'
      value: { metrics: { id: string; metrics?: Record<string, string>; target?: number }[] }
    }
    expect(projectOut.value.metrics).toContainEqual(
      expect.objectContaining({
        id: 'cac',
        metrics: { ad_spend: 'ad_spend', new_customers: 'new_customers' },
        target: 150,
      }),
    )

    const listOut = toolOutput(prompts[7], 'list_metrics') as {
      type: 'json'
      value: { metrics: { id: string }[] }
    }
    expect(listOut.value.metrics.map((m) => m.id)).toEqual(['cac', 'new_customers'])

    const queryOut = toolOutput(prompts[8], 'query_metric') as {
      type: 'json'
      value: {
        rows: Record<string, unknown>[]
        target?: number
        tables: string[]
        trust: { timezone: string }
      }
    }
    expect(queryOut.value.rows).toEqual([{ region: 'EMEA', value: 200 }])
    expect(queryOut.value.target).toBe(150)
    expect(queryOut.value.tables).toEqual(['models.ad_spend_daily', 'models.customers'])
    expect(queryOut.value.trust.timezone).toBeTruthy()

    const deleteOut = toolOutput(prompts[9], 'delete_metric') as { type: string; value: unknown }
    expect(JSON.stringify(deleteOut.value)).toMatch(/cac/i)
    expect((await engine.metricList(owner)).metrics.map((m) => m.id)).toEqual([
      'ad_spend',
      'cac',
      'new_customers',
    ])
  })
})
