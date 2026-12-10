import { UTC } from '@etlo/calendar'
import { afterEach, expect, test } from 'bun:test'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { MockLanguageModelV4 } from 'ai/test'
import { DEMO_METRIC_IDS } from '../workspace/demo-seed.ts'
import { agentInstructions } from './agent.ts'
import {
  cleanup,
  demoEngine,
  member,
  metaOf,
  openTestEngine,
  owner,
  workspaceOf,
} from '../testing/harness.ts'
import {
  communityEngine,
  converse,
  scriptedModel,
  step,
  systemPrompt,
  toolOutput,
  user,
} from './agent-fixtures.ts'

afterEach(cleanup)

const ownersWidget = {
  id: 'won_by_owner',
  title: 'Won by owner',
  type: 'bar',
  x: 'owner',
  y: 'won',
  format: 'currency',
  sql: 'select owner, sum(amount) as won from models.deals where is_won group by 1 order by 2 desc',
}

test('the agent can save a combo widget: a mark and a right axis on a column', async () => {
  const combo = {
    id: 'revenue_and_deals',
    title: 'Revenue and deals',
    type: 'bar',
    x: 'month',
    y: ['won_revenue', 'won_deals'],
    format: 'currency',
    columns: { won_deals: { mark: 'line', axis: 'right', format: 'number' } },
    sql: "select strftime(month, '%Y-%m') as month, won_revenue, won_deals from models.monthly_revenue",
  }
  const script = [
    step({ tool: 'save_dashboard', input: { id: 'combo', title: 'Combo', blocks: [combo] } }),
    step({ text: 'Added revenue bars with the deal count as a line.' }),
  ]
  let steps = 0
  const model = new MockLanguageModelV4({ doStream: async () => script[steps++]! })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('Chart revenue and deals per month')] })

  expect(turn.answer).toContain('"saved":true')
  const saved = (await workspaceOf(engine).dashboards()).find((d) => d.id === 'combo')
  const widget = saved?.blocks.find((b) => b.id === 'revenue_and_deals')
  expect(widget && 'columns' in widget ? widget.columns : undefined).toEqual({
    won_deals: { mark: 'line', axis: 'right', format: 'number' },
  })
})

const wonByBucket = {
  id: 'won_by_bucket',
  title: 'Won over time',
  type: 'bar',
  x: 'bucket',
  y: 'won',
  format: 'currency',
  completePeriodsOnly: true,
  sql: 'select {{grain: closed_at}} as bucket, sum(amount) as won from models.deals where is_won group by 1 order by 1',
}

const stagePivot = {
  id: 'deals_by_owner_and_stage',
  title: 'Deals by owner and stage',
  type: 'pivot',
  x: 'owner',
  series: 'stage',
  y: 'deals',
  totals: false,
  heat: true,
  sql: 'select owner, stage, count(*) as deals from models.deals group by 1, 2 order by 1, 2',
}

const stageFunnel = {
  id: 'stage_funnel',
  title: 'Pipeline funnel',
  type: 'funnel',
  x: 'stage',
  y: 'deals',
  palette: 'ocean',
  sql: "select stage, count(*) as deals from models.deals group by 1 order by list_position(['appointment', 'qualified', 'proposal', 'negotiation', 'closed_won'], stage)",
}

const pipelineBridge = {
  id: 'pipeline_bridge',
  title: 'Pipeline bridge',
  type: 'waterfall',
  x: 'step',
  y: 'change',
  format: 'currency',
  total: false,
  sql: "select 'New' as step, sum(amount) as change from models.deals union all select 'Won', -sum(amount) from models.deals where is_won",
}

test('the agent can explore, recover from a validation error and save a dashboard', async () => {
  const script = [
    step({ tool: 'list_tables', input: {} }),
    step({ tool: 'run_query', input: { sql: 'select count(distinct owner) as owners from models.deals' } }),
    step({
      tool: 'save_dashboard',
      input: { id: 'owners', title: 'Owners', blocks: [{ ...ownersWidget, y: 'total' }] },
    }),
    step({
      tool: 'save_dashboard',
      input: {
        id: 'owners',
        title: 'Owners',
        filters: [
          { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
          { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
        ],
        blocks: [
          { ...ownersWidget, ignoresFilters: true },
          wonByBucket,
          stagePivot,
          stageFunnel,
          { ...ownersWidget, id: 'top_owners', limit: 5 },
          pipelineBridge,
        ],
      },
    }),
    step({ text: 'Added a won-by-owner chart.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { dashboardId: 'sales', messages: [user('Show won revenue by owner')] })

  expect(prompts).toHaveLength(5)
  expect(JSON.stringify(prompts[0])).toContain('The user was looking at the dashboard \\"sales\\"')
  expect(turn.answer).toContain('"saved":false')
  expect(turn.answer).toContain('Column \\"total\\" is not in the result')
  expect(turn.answer).toContain('"saved":true')
  expect(turn.answer).toContain('Added a won-by-owner chart.')

  const dashboards = await workspaceOf(engine).dashboards()
  expect(dashboards.map((d) => d.id).sort()).toEqual(['owners', 'sales'])

  expect(turn.answer).toContain(`"turnId":"${turn.turnId}"`)
  const entry = (await engine.historyEntries(owner)).find((e) => e.turnId === turn.turnId)
  expect(entry?.title).toBe('Agent: Show won revenue by owner')
  const view = await engine.dashboard(owner, 'owners')
  expect(view.widgets[0]!.result!.rows).toHaveLength(8)
  expect(view.dashboard.filters).toEqual([
    { id: 'period', label: 'Period', type: 'date_range', default: 'last_30_days' },
    { id: 'grain', label: 'Grain', type: 'grain', default: 'auto', follows: 'period' },
  ])
  expect(view.widgets[1]!.grain).toBe('day')
  expect(JSON.stringify(prompts[0])).toContain('{{grain: ')
  expect(JSON.stringify(prompts[0])).toContain('Default a grain filter to auto')
  expect(view.widgets[0]!.ignoresFilters).toBe(true)
  const pivot = view.dashboard.blocks.find((block) => block.id === stagePivot.id)
  expect(pivot).toMatchObject({ type: 'pivot', totals: false, heat: true, width: 'full', height: 'tall' })
  expect(JSON.stringify(prompts[0])).toContain('two dimensions')
  const funnel = view.dashboard.blocks.find((block) => block.id === stageFunnel.id)
  expect(funnel).toMatchObject({ type: 'funnel', palette: 'ocean', width: 'half', height: 'medium' })
  expect(JSON.stringify(prompts[0])).toContain('palette: default, sunset or neon')
  expect(JSON.stringify(prompts[0])).toContain('ordered stages → funnel')
  const bridge = view.dashboard.blocks.find((block) => block.id === pipelineBridge.id)
  expect(bridge).toMatchObject({ type: 'waterfall', total: false, width: 'half', height: 'medium' })
  expect(JSON.stringify(prompts[0])).toContain('signed movements between two totals')
  expect(view.dashboard.blocks[1]).toMatchObject({ completePeriodsOnly: true })
  expect(JSON.stringify(prompts[0])).toContain('completePeriodsOnly')
  expect(view.dashboard.blocks.find((block) => block.id === 'top_owners')).toMatchObject({ limit: 5 })
  const topOwners = view.widgets.find((widget) => widget.id === 'top_owners')!
  expect(topOwners.result!.rows.map((row) => row.owner).at(-1)).toBe('Other')
  expect(topOwners.result!.rows).toHaveLength(6)
  expect(JSON.stringify(prompts[0])).toContain('limit: N')

  expect(turn.usage).toMatchObject({ model: 'mock-model-id', inputTokens: 50, outputTokens: 50 })
  expect(metaOf(engine).chat.turns(1)).toEqual([
    expect.objectContaining({ id: turn.turnId, userId: owner.subject.id, ...turn.usage }),
  ])
})

test('the agent deletes what depends on a source before the source, and the turn undoes as one', async () => {
  const script = [
    step({ tool: 'delete_source', input: { sourceId: 'demo' } }),
    step({ tool: 'delete_dashboard', input: { id: 'sales' } }),
    ...DEMO_METRIC_IDS.map((id) => step({ tool: 'delete_metric', input: { id } })),
    step({ tool: 'delete_model', input: { name: 'monthly_revenue' } }),
    step({ tool: 'delete_model', input: { name: 'deals' } }),
    step({ tool: 'delete_source', input: { sourceId: 'demo' } }),
    step({ text: 'Removed.' }),
  ]
  let calls = 0
  const model = new MockLanguageModelV4({ doStream: async () => script[calls++]! })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('Delete the demo source and all of it')] })
  expect(turn.answer).toContain("Change or delete what reads demo's tables first: model deals")
  expect(turn.answer).toContain('"deleted":"demo"')
  expect(await workspaceOf(engine).sources()).toEqual([])
  expect(await workspaceOf(engine).models()).toEqual([])

  const entry = (await engine.historyEntries(owner)).find((e) => e.turnId === turn.turnId)
  expect(entry?.title).toBe('Agent: Delete the demo source and all of it')
  await engine.undo(owner, { turnId: turn.turnId })
  expect((await workspaceOf(engine).sources()).map((source) => source.id)).toEqual(['demo'])
  expect((await workspaceOf(engine).dashboards()).map((dashboard) => dashboard.id)).toEqual(['sales'])
})

test("the project the agent reads lists the project's connectors, never the community's as if they were in it", async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'get_project', input: {} }),
    step({
      tool: 'add_source',
      input: { connector: '@etlo/tracker', name: 'Issues', config: { api_key: 'k3y' } },
    }),
    step({ tool: 'get_project', input: {} }),
    step({ text: 'Read it.' }),
  ])
  const engine = await communityEngine(model)

  await converse(engine, { messages: [user('What is connected?')] })

  const before = JSON.stringify(prompts[1])
  expect(before).not.toContain('"id":"tracker"')
  expect(before).not.toContain('"id":"invoicer"')
  const after = JSON.stringify(prompts[3])
  expect(after).toMatch(/"id":"tracker","name":"Tracker",[^}]*"origin":"project"/)
  expect(after).not.toContain('"id":"invoicer"')
})

test('the project overview names every connector, source, model and dashboard, without their SQL', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'get_project', input: {} }),
    step({ text: 'Read it.' }),
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  await converse(engine, { messages: [user('What is in this project?')] })

  const project = toolOutput(prompts[1], 'get_project').value
  expect(project).toMatchObject({
    connectors: [
      { id: 'demo', name: 'Demo CRM', origin: 'builtin' },
      { id: 'csv', name: 'CSV file', origin: 'builtin' },
      { id: 'postgres', name: 'Postgres', origin: 'builtin' },
    ],
    sources: [{ id: 'demo', name: 'Demo CRM', connector: 'demo' }],
    models: [
      { name: 'deals', description: expect.stringContaining('CRM deal') },
      { name: 'monthly_revenue', description: expect.stringContaining('Closed-won revenue') },
    ],
    dashboards: [
      {
        id: 'sales',
        title: 'Sales pipeline',
        filters: [
          { id: 'period', label: 'Period', type: 'date_range' },
          { id: 'owner', label: 'Owner', type: 'select' },
        ],
      },
    ],
  })
  const [sales] = (project as { dashboards: { blocks: unknown[] }[] }).dashboards
  expect(sales!.blocks.slice(0, 2)).toEqual([
    { id: 'intro', type: 'text', title: 'This period' },
    { id: 'open_pipeline', type: 'kpi', title: 'Open pipeline' },
  ])
  const blockIds = (await workspaceOf(engine).dashboards())[0]!.blocks.map((block) => block.id)
  expect(sales!.blocks.map((block) => (block as { id: string }).id)).toEqual(blockIds)
  expect(JSON.stringify(project)).not.toMatch(/select\s|"sql"|"options"/i)
  expect(JSON.stringify(project).length).toBeLessThan(3500)
})

test('get_dashboard and get_model read one definition whole, and name what exists for an unknown id', async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'get_dashboard', input: { id: 'sales' } }),
    step({ tool: 'get_model', input: { name: 'deals' } }),
    step({ tool: 'get_dashboard', input: { id: 'pipeline' } }),
    step({ tool: 'get_model', input: { name: 'revenue' } }),
    step({ text: 'Read them.' }),
  ])
  const engine = await demoEngine({ languageModel: async () => model })

  await converse(engine, { messages: [user('Show me the sales dashboard and the deals model')] })

  const [sales] = await workspaceOf(engine).dashboards()
  expect(toolOutput(prompts[1], 'get_dashboard')).toMatchObject({ type: 'json', value: sales })
  expect(JSON.stringify(sales)).toContain('"sql":"select sum(amount) as value from models.deals')
  const [deals] = await workspaceOf(engine).models()
  expect(toolOutput(prompts[2], 'get_model')).toMatchObject({
    type: 'json',
    value: { ...deals, checks: [], checkStatus: 'none', timeColumn: 'closed_at' },
  })
  expect(deals!.sql).toContain('left join demo.owner o on o.id = d.owner_id')
  expect(toolOutput(prompts[3], 'get_dashboard')).toEqual({
    type: 'error-text',
    value: 'Error: Unknown dashboard "pipeline". Dashboards: sales',
  })
  expect(toolOutput(prompts[4], 'get_model')).toEqual({
    type: 'error-text',
    value: 'Error: Unknown model "revenue". Models: deals, monthly_revenue',
  })
})

test("get_dashboard answers an unreadable dashboard's problem, not that it is unknown", async () => {
  const { model, prompts } = scriptedModel([
    step({ tool: 'get_dashboard', input: { id: 'margins' } }),
    step({ text: 'Its file needs fixing.' }),
  ])
  const engine = await demoEngine({ languageModel: async () => model })
  const margin = { id: 'margin', title: 'Margin', type: 'kpi', sql: 'select 1 as value', format: 'decimal' }
  await writeFile(
    join(workspaceOf(engine).root, 'dashboards', 'margins.json'),
    JSON.stringify({ id: 'margins', title: 'Margins', blocks: [margin] }),
  )

  await converse(engine, { messages: [user('What is wrong with the margins dashboard?')] })

  const { unreadable } = await workspaceOf(engine).dashboardFiles()
  expect(unreadable.map((file) => file.id)).toEqual(['margins'])
  expect(toolOutput(prompts[1], 'get_dashboard')).toEqual({
    type: 'error-text',
    value: `Error: ${unreadable[0]!.problem}`,
  })
})

test('the agent edits a dashboard from its get_dashboard definition and keeps its other blocks', async () => {
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      if (prompts.length === 1) return step({ tool: 'get_dashboard', input: { id: 'sales' } })
      if (prompts.length === 2) {
        const read = toolOutput(options.prompt, 'get_dashboard').value as { blocks: unknown[] }
        const edited = { ...read, blocks: [...read.blocks, ownersWidget] }
        return step({ tool: 'save_dashboard', input: edited })
      }
      return step({ text: 'Added won revenue by owner to Sales pipeline.' })
    },
  })
  const engine = await demoEngine({ languageModel: async () => model })
  const before = (await workspaceOf(engine).dashboards())[0]!.blocks.map((block) => block.id)

  const turn = await converse(engine, {
    dashboardId: 'sales',
    messages: [user('Add won revenue by owner to this dashboard')],
  })

  expect(turn.answer).toContain('"saved":true')
  const [sales] = await workspaceOf(engine).dashboards()
  expect(sales!.title).toBe('Sales pipeline')
  expect(sales!.filters?.map((filter) => filter.id)).toEqual(['period', 'owner'])
  expect(sales!.blocks.map((block) => block.id)).toEqual([...before, 'won_by_owner'])
  expect(before).toContain('stalled_deals')
})

test('the agent saves a KPI that compares with the previous period through the period filter', async () => {
  const kpi = {
    id: 'won_revenue',
    title: 'Won revenue',
    type: 'kpi',
    format: 'currency',
    sql: 'select sum(amount) filter (where {{period: closed_at}}) as value, sum(amount) filter (where {{period.previous: closed_at}}) as previous from models.deals where is_won',
  }
  const dashboard = {
    id: 'revenue',
    title: 'Revenue',
    filters: [{ id: 'period', label: 'Period', type: 'date_range', default: 'last_month' }],
    blocks: [kpi],
  }
  const script = [
    step({ tool: 'save_dashboard', input: dashboard }),
    step({ text: 'Added won revenue against the month before.' }),
  ]
  const prompts: unknown[] = []
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt)
      return script[prompts.length - 1]!
    },
  })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('Show won revenue against last month')] })

  expect(turn.answer).toContain('"saved":true')
  const view = await engine.dashboard(owner, 'revenue')
  const widget = view.widgets[0]!
  expect(widget.error).toBeNull()
  expect(widget.result!.columns.map((column) => column.name)).toEqual(['value', 'previous'])
  expect(widget.comparison).toMatchObject({ kind: 'previous' })

  const instructions = agentInstructions({ principal: owner, timezone: UTC })
  expect(instructions).toContain('{{period.previous: closed_at}}')
  expect(instructions).toContain('{{period.year_ago: closed_at}}')
  expect(instructions).toContain('filter (where {{period: closed_at}}) as value')
})

test("the agent saves a dashboard's description, which its instructions teach", async () => {
  const description = 'Won revenue by owner, for the Monday pipeline review.'
  const script = [
    step({
      tool: 'save_dashboard',
      input: { id: 'owners', title: 'Owners', description, blocks: [ownersWidget] },
    }),
    step({ text: 'Saved Owners.' }),
  ]
  let calls = 0
  const model = new MockLanguageModelV4({ doStream: async () => script[calls++]! })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('Show won revenue by owner')] })

  expect(turn.answer).toContain('"saved":true')
  expect((await engine.dashboard(owner, 'owners')).dashboard.description).toBe(description)
  expect(agentInstructions({ principal: owner, timezone: UTC })).toContain(
    'description: a sentence or two under the title',
  )
})

test("every role's instructions send the agent to get_dashboard to change a dashboard, not to the whole project", () => {
  for (const principal of [owner, member]) {
    const instructions = agentInstructions({ principal, timezone: UTC, dashboardId: 'sales' })
    expect(instructions).toContain('To change a dashboard, read it with get_dashboard')
    expect(instructions).toContain('what that message meant by "this", "it" or "this dashboard"')
    expect(instructions).not.toMatch(/get_project[^.\n]*(dashboard|definition)/)
  }
})

test("the agent's prompt names the project timezone and moves times to it with local_time", async () => {
  const { model, prompts } = scriptedModel([step({ text: 'Orders per day, cut at midnight in New York.' })])
  const engine = await openTestEngine({
    projectTimezone: 'America/New_York',
    languageModel: async () => model,
  })

  await converse(engine, { messages: [user('Show orders per day')] })

  const system = systemPrompt(prompts[0])
  expect(system).toMatch(/the project timezone is America\/New_York/i)
  expect(system).toContain('local_time(')
  expect(system).toContain('local_time(now())::date')
  expect(system).not.toContain('now() is UTC')
})

test('the instructions teach live values beside the text block, and the placeholder beside widget SQL', () => {
  for (const editor of [undefined, {}]) {
    const instructions = agentInstructions({ principal: owner, timezone: UTC, dashboardId: 'sales', editor })
    const layout = instructions.slice(
      instructions.indexOf('Layout:'),
      instructions.indexOf('Dashboard filters:'),
    )
    for (const form of [
      '{{revenue_kpi.value}}',
      '{{by_region.region: first}}',
      '{{revenue_kpi.change}}',
      '{{revenue_kpi.comparison}}',
      '{{period}}',
    ]) {
      expect(layout).toContain(form)
    }
    expect(layout).toContain("In a text block's markdown, {{…}} is a live value")
    expect(layout).toContain('never typed')
    expect(layout).toContain('add the widget')
    expect(layout).toContain('The period a change was compared with is that widget')
    expect(layout).toContain('ORDER BY')
    expect(layout).toContain('never one per widget')
    expect(layout).toContain('liveValues')
    expect(layout).toContain('repair those sentences in the same turn')
    expect(instructions).toContain('In widget SQL, {{…}} is a filter placeholder')
  }
})

test('save_dashboard refuses a summary whose live value reads a column the widget lacks, then saves the repaired one', async () => {
  const dashboard = (markdown: string) => ({
    id: 'owners',
    title: 'Owners',
    blocks: [{ id: 'summary', type: 'text', markdown }, ownersWidget],
  })
  const script = [
    step({ tool: 'save_dashboard', input: dashboard('{{won_by_owner.name: first}} leads') }),
    step({ tool: 'save_dashboard', input: dashboard('{{won_by_owner.owner: first}} leads') }),
    step({ text: 'Saved Owners.' }),
  ]
  let calls = 0
  const model = new MockLanguageModelV4({ doStream: async () => script[calls++]! })
  const engine = await demoEngine({ languageModel: async () => model })

  const turn = await converse(engine, { messages: [user('Who leads?')] })

  expect(turn.answer).toContain(
    'The live value {{won_by_owner.name: first}} doesn\'t resolve: Won by owner has no column \\"name\\"; its columns are owner and won',
  )
  expect(turn.answer).toContain(
    '"liveValues":[{"block":"summary","liveValue":"{{won_by_owner.owner: first}}","state":"value"',
  )
  expect((await workspaceOf(engine).dashboard('owners'))?.blocks[0]).toMatchObject({
    markdown: '{{won_by_owner.owner: first}} leads',
  })
})
