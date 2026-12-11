import { UTC } from '@etlo/calendar'
import { afterEach, describe, expect, test } from 'bun:test'
import type { DashboardDef } from '../shared/types.ts'
import { cleanup, demoEngine, member, openTestEngine, owner, viewer } from '../testing/harness.ts'
import { agentInstructions } from './agent.ts'
import { converse, scriptedModel, step, systemPrompt, toolOutput, user, userTexts } from './agent-fixtures.ts'

afterEach(cleanup)

const pipeline: DashboardDef = {
  id: 'pipeline',
  title: 'Pipeline',
  filters: [
    { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
  ],
  blocks: [
    {
      id: 'won_by_month',
      title: 'Won by month',
      type: 'bar',
      rows: 'select id, closed_at, amount, owner, stage, country from models.deals where is_won and {{period: closed_at}}',
      sql: 'select {{grain: closed_at}} as bucket, {{breakdown}} as split, sum(amount) as won from rows group by all order by 1',
      x: 'bucket',
      y: 'won',
      series: 'split',
      breakdowns: [{ column: 'owner' }, { column: 'country' }],
      breakdown: 'owner',
    },
  ],
}

async function exploringEngine(script: ReturnType<typeof step>[]) {
  const { model, prompts } = scriptedModel(script)
  const engine = await demoEngine({ languageModel: async () => model })
  expect((await engine.saveDashboard(owner, pipeline)).result.saved).toBe(true)
  return { engine, prompts }
}

function noteLines(text: string) {
  const lines = text.split('\n')
  return lines.slice(lines.indexOf('<context>') + 1, lines.indexOf('</context>'))
}

describe("the agent's instructions for the explore view", () => {
  const told = [
    agentInstructions({ principal: owner, timezone: UTC }),
    agentInstructions({ principal: member, timezone: UTC, dashboardId: 'sales', editor: {} }),
  ]

  test('the widgets they show save as the agent writes them: a grain, breakdowns, and rows behind both values of a kpi', async () => {
    for (const text of told) {
      expect(text).toContain('previous_rows')
      expect(text).toContain('{{breakdown}}')
    }
    const widget = {
      id: 'revenue',
      title: 'Revenue',
      type: 'bar',
      rows: 'select id, created_at, amount, status, plan, region, channel from models.orders where {{period: created_at}} [[and {{region: region}}]]',
      sql: 'select {{grain: created_at}} as bucket, {{breakdown}} as split, sum(amount) as revenue from rows group by all order by 1',
      x: 'bucket',
      y: 'revenue',
      series: 'split',
      breakdowns: [{ column: 'plan' }, { column: 'region' }, { column: 'channel', label: 'Channel' }],
      breakdown: 'plan',
    }
    const kpi = {
      id: 'total',
      title: 'Total',
      type: 'kpi',
      rows: 'select id, created_at, amount, status from models.orders where {{period: created_at}}',
      sql: 'select (select sum(amount) from rows) as value, (select sum(amount) from previous_rows) as previous',
    }
    const dashboard = {
      id: 'orders',
      title: 'Orders',
      filters: [
        { id: 'period', label: 'Period', type: 'date_range', default: 'all_time' },
        { id: 'grain', label: 'Grain', type: 'grain', default: 'month' },
        { id: 'region', label: 'Region', type: 'select', multiple: true, options: ['EMEA', 'US'] },
      ],
      blocks: [widget, kpi],
    }
    const { model } = scriptedModel([
      step({ tool: 'save_dashboard', input: dashboard }),
      step({ text: 'Saved Orders.' }),
    ])
    const engine = await openTestEngine({ languageModel: async () => model })
    await engine.saveModel(
      owner,
      'orders',
      `select * from (values
        (1, timestamp '2026-01-10 10:00:00', 100, 'paid', 'pro', 'EMEA', 'web'),
        (2, timestamp '2026-01-20 10:00:00', 200, 'paid', 'starter', 'US', 'direct'),
        (3, timestamp '2026-02-10 10:00:00', 300, 'refunded', 'pro', 'EMEA', 'partner')
      ) as t(id, created_at, amount, status, plan, region, channel)`,
    )

    const turn = await converse(engine, { messages: [user('Show revenue by month')] })

    expect(turn.answer).toContain('"saved":true')
    const explored = await engine.explore(viewer, 'orders', { widgetId: 'revenue', breakdown: 'region' })
    expect(explored.widget.grain).toBe('month')
    expect(explored.breakdowns).toEqual([
      { column: 'plan', label: 'plan' },
      { column: 'region', label: 'region' },
      { column: 'channel', label: 'Channel' },
    ])
    const drawn = explored.widget.result!.rows.map((row) => `${row.split} ${row.revenue}`)
    expect(drawn.toSorted()).toEqual(['EMEA 100', 'EMEA 300', 'US 200'])
    const behind = await engine.exploreRows(viewer, 'orders', {
      widgetId: 'revenue',
      breakdown: 'region',
      point: { x: '2026-01-01', series: 'EMEA' },
    })
    expect(behind.columns.map((column) => column.name)).toEqual([
      'id',
      'created_at',
      'amount',
      'status',
      'plan',
      'region',
      'channel',
    ])
    expect(behind.rows.map((row) => row.id)).toEqual([1])

    const february = { widgetId: 'total', filters: { period: '2026-02-01..2026-02-28' } }
    const total = await engine.explore(viewer, 'orders', february)
    expect(total.widget.result!.rows).toEqual([{ value: 300, previous: 300 }])
    const before = await engine.exploreRows(viewer, 'orders', { ...february, point: { comparison: true } })
    expect(new Set(before.rows.map((row) => row.id))).toEqual(new Set([1, 2]))
  })
})

describe('the agent in the explore view', () => {
  test('is told the widget by id and title, and that nothing was cut or clicked', async () => {
    const { engine, prompts } = await exploringEngine([step({ text: 'Closed-won revenue.' })])

    await converse(engine, {
      dashboardId: 'sales',
      explore: { widgetId: 'monthly_revenue' },
      messages: [user('What is this?')],
    })

    expect(userTexts(prompts[0])).toEqual([
      [
        '<context>',
        'The user was looking at the widget "monthly_revenue" ("Closed-won revenue by month") of the dashboard "sales" in the explore view; get_dashboard reads its sql and rows.',
        'Every filter there was at its default.',
        'No breakdown. Chart type: area.',
        'No point was clicked: the message is about the widget as it was cut.',
        '</context>',
        'What is this?',
      ].join('\n'),
    ])
  })

  test('is told the cut and the clicked point, a narrowing to no value apart from one to the text "null"', async () => {
    const { engine, prompts } = await exploringEngine([step({ text: 'One large deal closed.' })])

    await converse(engine, {
      dashboardId: 'pipeline',
      explore: {
        widgetId: 'won_by_month',
        filters: { period: 'last_12_months', grain: 'week' },
        grain: 'week',
        breakdown: 'country',
        narrowings: [
          { column: 'owner', value: 'Ada' },
          { column: 'stage', value: null },
          { column: 'country', value: 'null' },
        ],
        chartType: 'line',
        point: { x: '2026-03-02', series: 'Germany', value: 41200 },
      },
      messages: [user('Why is Germany 41,200 in the week of 2 March?')],
    })

    expect(noteLines(userTexts(prompts[0])[0]!)).toEqual([
      'The user was looking at the widget "won_by_month" ("Won by month") of the dashboard "pipeline" in the explore view; get_dashboard reads its sql and rows.',
      'The filter values there (the others at their defaults): {"period":"last_12_months","grain":"week"}',
      'Grain: week. Breakdown: country. Chart type: line.',
      'Narrowed to the widget rows where owner = "Ada", stage is null, country = "null".',
      'The clicked point is the value at x = "2026-03-02", series = "Germany": 41200.',
    ])
  })

  test('is told the active comparison, calculation, pace target, and paired comparison point figures', async () => {
    const { engine, prompts } = await exploringEngine([
      step({ text: 'Ahead of pace.' }),
      step({ text: 'Smoothed dip.' }),
      step({ text: 'Prior month finish.' }),
    ])

    await converse(engine, {
      dashboardId: 'pipeline',
      explore: {
        widgetId: 'won_by_month',
        filters: { period: 'this_month', grain: 'day' },
        grain: 'day',
        breakdown: null,
        chartType: 'line',
        comparison: 'previous',
        calculation: { kind: 'cumulative' },
        paceTarget: 480000,
        point: {
          x: '2026-03-15',
          value: 320000,
          comparisonValue: 290000,
          comparisonBucket: '2026-02-15',
        },
      },
      messages: [
        user('Why is cumulative Won by month $320,000 on Mar 15 vs $290,000 on Feb 15 (previous period)?'),
      ],
    })

    await converse(engine, {
      dashboardId: 'pipeline',
      explore: {
        widgetId: 'won_by_month',
        filters: { period: 'last_30_days', grain: 'day' },
        grain: 'day',
        breakdown: null,
        chartType: 'line',
        comparison: 'year_ago',
        calculation: { kind: 'rolling', window: 7 },
      },
      messages: [user('Why did the trend flatten?')],
    })

    await converse(engine, {
      dashboardId: 'pipeline',
      explore: {
        widgetId: 'won_by_month',
        filters: { period: 'this_month', grain: 'day' },
        grain: 'day',
        breakdown: null,
        chartType: 'line',
        comparison: 'previous',
        calculation: { kind: 'cumulative' },
        paceTarget: 480000,
        point: {
          x: '2026-03-28',
          comparison: true,
          value: 480000,
          comparisonBucket: '2026-02-28',
        },
      },
      messages: [user('Why was cumulative Won by month $480,000 on Feb 28 (previous period)?')],
    })

    expect(noteLines(userTexts(prompts[0])[0]!)).toEqual([
      'The user was looking at the widget "won_by_month" ("Won by month") of the dashboard "pipeline" in the explore view; get_dashboard reads its sql and rows.',
      'The filter values there (the others at their defaults): {"period":"this_month","grain":"day"}',
      'Grain: day. No breakdown. Chart type: line. Comparison: previous period (pace target: 480000). Calculation: cumulative.',
      'The clicked point is the value at x = "2026-03-15": 320000 (comparison: 290000 at "2026-02-15").',
    ])
    expect(noteLines(userTexts(prompts[1])[0]!)).toEqual([
      'The user was looking at the widget "won_by_month" ("Won by month") of the dashboard "pipeline" in the explore view; get_dashboard reads its sql and rows.',
      'The filter values there (the others at their defaults): {"period":"last_30_days","grain":"day"}',
      'Grain: day. No breakdown. Chart type: line. Comparison: last year. Calculation: 7d rolling average.',
      'No point was clicked: the message is about the widget as it was cut.',
    ])
    expect(noteLines(userTexts(prompts[2])[0]!)).toEqual([
      'The user was looking at the widget "won_by_month" ("Won by month") of the dashboard "pipeline" in the explore view; get_dashboard reads its sql and rows.',
      'The filter values there (the others at their defaults): {"period":"this_month","grain":"day"}',
      'Grain: day. No breakdown. Chart type: line. Comparison: previous period (pace target: 480000). Calculation: cumulative.',
      'The clicked point is the comparison value at x = "2026-03-28" (comparison bucket "2026-02-28"): 480000.',
    ])
  })

  test("an earlier message keeps the cut it was sent with, and the instructions are the dashboard's", async () => {
    const { engine, prompts } = await exploringEngine([
      step({ text: 'By owner.' }),
      step({ text: 'It rose.' }),
      step({ text: 'The dashboard.' }),
    ])
    const exploring = { dashboardId: 'pipeline', explore: { widgetId: 'won_by_month' } }

    const first = await converse(engine, { ...exploring, messages: [user('What splits this?')] })
    const threadId = first.messages.at(-1)!.metadata?.threadId
    const second = await converse(engine, {
      dashboardId: 'pipeline',
      explore: { widgetId: 'won_by_month', breakdown: null, point: { comparison: true, value: 38000 } },
      threadId,
      messages: [...first.messages, user('And before?')],
    })
    await converse(engine, {
      dashboardId: 'pipeline',
      threadId,
      messages: [...second.messages, user('Back on the dashboard')],
    })

    const [earlier, latest, onDashboard] = userTexts(prompts[2])
    expect(noteLines(earlier!).slice(1)).toEqual([
      'Every filter there was at its default.',
      'Breakdown: owner. Chart type: bar.',
      'No point was clicked: the message is about the widget as it was cut.',
    ])
    expect(noteLines(latest!).slice(2)).toEqual([
      'No breakdown. Chart type: bar.',
      'The clicked point is the comparison value: 38000.',
    ])
    expect(noteLines(onDashboard!)).toEqual([
      'The user was looking at the dashboard "pipeline"; get_dashboard reads it.',
    ])
    expect(userTexts(prompts[1])).toEqual([earlier!, latest!])
    expect(systemPrompt(prompts[0])).toBe(systemPrompt(prompts[2]))
    expect(systemPrompt(prompts[1])).toBe(systemPrompt(prompts[2]))
  })

  test('a turn there names its dashboard, a widget of it, and not the dashboard editor too', async () => {
    const { engine, prompts } = await exploringEngine([step({ text: 'Never asked.' })])
    const sent = (request: object) => engine.streamAgentTurn(owner, { messages: [user('Why?')], ...request })

    await expect(sent({ explore: { widgetId: 'won_by_month' } })).rejects.toThrow(
      'A turn in the explore view names the dashboard its widget is on (dashboardId)',
    )
    await expect(sent({ dashboardId: 'nope', explore: { widgetId: 'won_by_month' } })).rejects.toThrow(
      'Unknown dashboard "nope"',
    )
    await expect(sent({ dashboardId: 'sales', explore: { widgetId: 'won_by_month' } })).rejects.toThrow(
      'Unknown widget "won_by_month"; pick a widget of this dashboard: open_pipeline',
    )
    await expect(sent({ dashboardId: 'sales', explore: { widgetId: 'intro' } })).rejects.toThrow(
      'Unknown widget "intro"',
    )
    await expect(
      sent({ dashboardId: 'pipeline', editor: {}, explore: { widgetId: 'won_by_month' } }),
    ).rejects.toThrow('The dashboard editor has no explore view: send editor or explore, not both')
    expect(prompts).toHaveLength(0)
    expect(await engine.threads(owner)).toEqual([])
  })
})

describe('what the explore view asks of the agent', () => {
  test("Ask why arrives as the reader's own message, the point it names in its context note and kept with the thread", async () => {
    const { engine, prompts } = await exploringEngine([step({ text: 'Two large deals closed.' })])
    const question = 'Why is Ada 41,200 in Mar 2026?'
    const point = { x: '2026-03-01 00:00:00', series: 'Ada', value: 41200 }

    const turn = await converse(engine, {
      dashboardId: 'pipeline',
      explore: {
        widgetId: 'won_by_month',
        filters: {},
        grain: 'month',
        breakdown: 'owner',
        narrowings: [],
        chartType: 'bar',
        point,
      },
      messages: [user(question)],
    })

    const [sent] = userTexts(prompts[0])
    expect(noteLines(sent!).slice(2)).toEqual([
      'Grain: month. Breakdown: owner. Chart type: bar.',
      'The clicked point is the value at x = "2026-03-01 00:00:00", series = "Ada": 41200.',
    ])
    expect(sent!.endsWith(`</context>\n${question}`)).toBe(true)
    const threadId = turn.messages.at(-1)!.metadata!.threadId!
    const [asked] = (await engine.thread(owner, threadId)).messages
    expect(asked!.role).toBe('user')
    expect(asked!.parts).toEqual([{ type: 'text', text: question }])
    expect(asked!.metadata?.context?.explore?.point).toEqual({ ...point, comparison: false })
  })

  test('"Ask the agent to add it" changes the selected widget in the draft, and the dashboard offers it once the member saves', async () => {
    const stated = {
      rows: 'select name, company, amount, stage, owner from models.deals where not is_closed [[and owner in {{owner}}]]',
      sql: 'select owner, sum(amount) as pipeline from rows group by owner order by pipeline desc',
    }
    const { model, prompts } = scriptedModel([
      step({ tool: 'update_block', input: { id: 'pipeline_by_owner', set: stated } }),
      step({ text: 'It states its rows now.' }),
    ])
    const engine = await demoEngine({ languageModel: async () => model })
    const request =
      'Make "Open pipeline by owner" state its rows, so a point has rows behind it and a value can be kept in the explore view.'

    await converse(engine, {
      dashboardId: 'sales',
      editor: { selected: 'pipeline_by_owner', filterValues: {} },
      messages: [user(request)],
    })

    const [sent] = userTexts(prompts[0])
    expect(sent).toContain('The selected block is "pipeline_by_owner" (bar, "Open pipeline by owner").')
    expect(sent!.endsWith(`\n${request}`)).toBe(true)
    expect(toolOutput(prompts[1], 'update_block').value).toMatchObject({
      applied: true,
      changed: ['pipeline_by_owner'],
    })
    const draft = await engine.dashboardDraft(owner, 'sales')
    expect(draft.dashboard.blocks.find((block) => block.id === 'pipeline_by_owner')).toMatchObject(stated)
    const unsaved = await engine.explore(viewer, 'sales', { widgetId: 'pipeline_by_owner' })
    expect(unsaved.hasRows).toBe(false)

    await engine.saveDashboardDraft(owner, 'sales')

    const saved = await engine.explore(viewer, 'sales', { widgetId: 'pipeline_by_owner' })
    expect(saved.hasRows).toBe(true)
    expect(saved.narrowable.rowsBehind).toBe(true)
  })
})
