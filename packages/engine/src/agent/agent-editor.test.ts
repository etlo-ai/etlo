import { afterEach, describe, expect, test } from 'bun:test'
import { MockLanguageModelV4 } from 'ai/test'
import type { Engine } from '../engine.ts'
import { cleanup, demoEngine, owner, workspaceOf } from '../testing/harness.ts'
import { converse, step, toolOutput, user, userTexts } from './agent-fixtures.ts'

afterEach(cleanup)

describe('the agent in the dashboard editor', () => {
  function editorModel(script: ReturnType<typeof step>[]) {
    const calls: { system: string; tools: string[]; prompt: unknown }[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        const system = options.prompt.find((message) => message.role === 'system')
        calls.push({
          system: system?.role === 'system' ? system.content : '',
          tools: (options.tools ?? []).map((offered) => offered.name).sort(),
          prompt: options.prompt,
        })
        return script[calls.length - 1]!
      },
    })
    return { model, calls }
  }

  test('reads models and runs queries, and writes only the draft: no save, delete or source tools', async () => {
    const { model, calls } = editorModel([
      step({ tool: 'update_block', input: { id: 'monthly_revenue', set: { type: 'bar' } } }),
      step({ text: 'It is a bar chart now.' }),
    ])
    const engine = await demoEngine({ languageModel: async () => model })
    const saved = (await workspaceOf(engine).dashboard('sales'))!

    const turn = await converse(engine, {
      dashboardId: 'sales',
      editor: { selected: 'monthly_revenue', filterValues: { period: 'last_30_days' } },
      messages: [user('Show as bars')],
    })

    expect(calls[0]!.tools).toEqual([
      'add_block',
      'get_draft',
      'get_lineage',
      'get_model',
      'list_metrics',
      'list_tables',
      'move_block',
      'query_metric',
      'remove_block',
      'remove_filter',
      'run_query',
      'set_dashboard',
      'set_filter',
      'update_block',
    ])
    expect(toolOutput(calls[1]!.prompt, 'update_block').value).toEqual({
      applied: true,
      changed: ['monthly_revenue'],
      filters: [],
      title: 'Closed-won revenue by month',
      liveValues: [],
      unresolved: [],
    })
    const draft = await engine.dashboardDraft(owner, 'sales')
    expect(draft.dashboard.blocks.find((block) => block.id === 'monthly_revenue')?.type).toBe('bar')
    expect(await workspaceOf(engine).dashboard('sales')).toEqual(saved)
    expect((await engine.historyEntries(owner)).map((entry) => entry.turnId)).not.toContain(turn.turnId)
  })

  test('adds a filter one at a time: the draft keeps the defaults the user set since, and the filter is named', async () => {
    const stage = { id: 'stage', label: 'Stage', type: 'text' as const }
    const { model, calls } = editorModel([
      step({ tool: 'set_filter', input: { filter: stage } }),
      step({ text: 'Added a Stage filter.' }),
    ])
    const engine = await demoEngine({ languageModel: async () => model })
    const saved = (await workspaceOf(engine).dashboard('sales'))!
    const filters = saved.filters!.map((filter) =>
      filter.id === 'period' ? { ...filter, default: 'last_30_days' } : filter,
    )
    await engine.replaceDashboardDraft(owner, 'sales', { ...saved, filters })

    await converse(engine, { dashboardId: 'sales', editor: {}, messages: [user('Add a stage filter')] })

    expect(toolOutput(calls[1]!.prompt, 'set_filter').value).toEqual({
      applied: true,
      changed: [],
      filters: ['stage'],
      title: 'Stage',
      liveValues: [],
      unresolved: [],
    })
    const draft = await engine.dashboardDraft(owner, 'sales')
    expect(draft.dashboard.filters).toEqual([...filters, stage])
    expect(calls[0]!.system).toContain(
      "when it has changed, the latest message's context note carries the whole draft",
    )
  })

  test('is told the draft, the filter values and the selected block, and to say what widgets cannot do yet', async () => {
    const { model, calls } = editorModel([step({ text: 'Widgets cannot set an axis title yet.' })])
    const engine = await demoEngine({ languageModel: async () => model })
    await engine.editDashboardDraft(owner, 'sales', { kind: 'settings', title: 'Pipeline' })

    await converse(engine, {
      dashboardId: 'sales',
      editor: { selected: 'monthly_revenue', filterValues: { period: 'last_30_days' } },
      messages: [user('Add an axis title')],
    })

    const { system, prompt } = calls[0]!
    const [note] = userTexts(prompt)
    expect(note).toContain(
      'The user was editing the dashboard "sales". The selected block is "monthly_revenue" (area, "Closed-won revenue by month").',
    )
    expect(note).toContain('{"period":"last_30_days"}')
    expect(note).toContain('"title":"Pipeline"')
    expect(note).toEndWith('</context>\nAdd an axis title')
    expect(system).not.toContain('monthly_revenue')
    expect(system).not.toContain('Pipeline')
    expect(system).toContain("say plainly that widgets can't do that yet, do the closest thing they can")
    expect(system).toContain(
      'A goal or target on a kpi is its goal field; on a chart it is a referenceLines entry.',
    )
    expect(system).not.toContain('save_dashboard runs every')
    expect(system).not.toContain('Connectors:')
  })

  test("a thread's next turn reads the block selected now, while each earlier message keeps its own", async () => {
    const { model, calls } = editorModel([
      step({ text: 'A KPI has no colours.' }),
      step({ text: 'Shaded it.' }),
      step({ text: 'Renamed it.' }),
    ])
    const engine = await demoEngine({ languageModel: async () => model })

    const first = await converse(engine, {
      dashboardId: 'sales',
      editor: { selected: 'won_revenue' },
      messages: [user('Add some colours to this')],
    })
    const threadId = first.messages.at(-1)!.metadata?.threadId
    const second = await converse(engine, {
      dashboardId: 'sales',
      editor: { selected: 'stalled_deals' },
      threadId,
      messages: [...first.messages, user('I meant this table')],
    })
    await engine.editDashboardDraft(owner, 'sales', { kind: 'settings', title: 'Pipeline' })
    await converse(engine, {
      dashboardId: 'sales',
      editor: { selected: 'stalled_deals' },
      threadId,
      messages: [...second.messages, user('Now check the title')],
    })

    const [earlier, latest] = userTexts(calls[1]!.prompt)
    expect(earlier).toContain('The selected block is "won_revenue" (kpi, "Won revenue").')
    expect(earlier).toContain('The draft as this message was sent')
    expect(latest).toContain('The selected block is "stalled_deals" (table, "Stalled deals").')
    expect(latest).not.toContain('The draft as this message was sent')
    expect(calls[1]!.system).toBe(calls[0]!.system)

    const [firstOnThird, secondOnThird, thirdOnThird] = userTexts(calls[2]!.prompt)
    expect(firstOnThird).toBe(earlier)
    expect(secondOnThird).toBe(latest)
    expect(thirdOnThird).toContain('The draft as this message was sent')
    expect(thirdOnThird).toContain('"title":"Pipeline"')
  })

  test('outside the editor the block tools are not offered, and an editor turn needs its dashboard', async () => {
    const { model, calls } = editorModel([step({ text: 'Hello.' })])
    const engine = await demoEngine({ languageModel: async () => model })

    await converse(engine, { dashboardId: 'sales', messages: [user('Hi')] })

    expect(calls[0]!.tools).toContain('save_dashboard')
    expect(calls[0]!.tools).not.toContain('update_block')
    expect(calls[0]!.tools).not.toContain('get_draft')
    await expect(engine.streamAgentTurn(owner, { editor: {}, messages: [user('Hi')] })).rejects.toThrow(
      'A turn in the dashboard editor names the dashboard it edits',
    )
  })
})

describe('the agent writing live values in the dashboard editor', () => {
  const summary = 'Won {{won_revenue.value}} ({{won_revenue.change}} vs {{won_revenue.comparison}})'

  async function editorTurn(
    script: ReturnType<typeof step>[],
    prepare?: (engine: Engine) => Promise<unknown>,
  ) {
    const prompts: unknown[] = []
    const model = new MockLanguageModelV4({
      doStream: async (options) => {
        prompts.push(options.prompt)
        return script[prompts.length - 1]!
      },
    })
    const engine = await demoEngine({ languageModel: async () => model })
    await prepare?.(engine)
    await converse(engine, { dashboardId: 'sales', editor: {}, messages: [user('Summarize this dashboard')] })
    const draft = await engine.dashboardDraft(owner, 'sales')
    return { prompts, draft }
  }

  test('a summary written with resolving live values comes back with each one resolved, raw, and lands as written', async () => {
    const block = { id: 'summary', type: 'text' as const, markdown: summary }
    const { prompts, draft } = await editorTurn([
      step({ tool: 'add_block', input: { block, before: 'open_pipeline' } }),
      step({ text: 'Added a summary.' }),
    ])

    const output = toolOutput(prompts[1], 'add_block').value
    expect(output).toMatchObject({
      applied: true,
      changed: ['summary'],
      title: expect.stringMatching(/^Won \{\{won_revenue\.value\}\} /),
      liveValues: [
        { block: 'summary', liveValue: '{{won_revenue.value}}', state: 'value', format: 'currency' },
        {
          block: 'summary',
          liveValue: '{{won_revenue.change}}',
          format: 'currency',
          comparison: { kind: 'previous' },
        },
        { block: 'summary', liveValue: '{{won_revenue.comparison}}', state: 'comparison', kind: 'previous' },
      ],
      unresolved: [],
    })
    expect(draft.dashboard.blocks.find((candidate) => candidate.id === 'summary')).toEqual(block)
  })

  test("a summary written with an unknown column is refused with the widget's columns, and the draft stays", async () => {
    const { prompts, draft } = await editorTurn([
      step({ tool: 'update_block', input: { id: 'intro', set: { markdown: 'Won {{won_revenue.total}}' } } }),
      step({ text: 'That column does not exist.' }),
    ])

    const output = toolOutput(prompts[1], 'update_block').value as { applied: boolean; errors: unknown[] }
    expect(output.applied).toBe(false)
    expect(output.errors).toEqual([
      {
        widget: 'intro',
        error: expect.stringMatching(
          /^The live value \{\{won_revenue\.total\}\} doesn't resolve: Won revenue has no column "total"; its columns are value, previous/,
        ),
      },
    ])
    expect(draft.draft).toBe(false)
  })

  test('removing a widget the summary reads is applied, and the result names the summary and its live values', async () => {
    const { prompts, draft } = await editorTurn(
      [step({ tool: 'remove_block', input: { id: 'won_revenue' } }), step({ text: 'Removed it.' })],
      (engine) =>
        engine.editDashboardDraft(owner, 'sales', {
          kind: 'update',
          id: 'intro',
          set: { markdown: summary },
        }),
    )

    const output = toolOutput(prompts[1], 'remove_block').value as { unresolved: unknown[] }
    expect(output).toMatchObject({ applied: true, liveValues: [] })
    expect(output.unresolved).toEqual(
      ['{{won_revenue.value}}', '{{won_revenue.change}}', '{{won_revenue.comparison}}'].map((liveValue) => ({
        block: 'intro',
        liveValue,
        missing: expect.stringContaining('No widget "won_revenue" on this dashboard'),
        validNames: expect.arrayContaining(['open_pipeline']),
      })),
    )
    expect(draft.dashboard.blocks.map((block) => block.id)).not.toContain('won_revenue')
  })
})
